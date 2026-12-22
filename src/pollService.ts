import {
  BufferJSON,
  getAggregateVotesInPollMessage,
  getKeyAuthor,
  proto,
  WAMessageKey,
  WAMessageUpdate,
  WASocket,
} from '@whiskeysockets/baileys';
import { SupabaseClient } from '@supabase/supabase-js';
import type { Logger } from 'pino';
import { assertGroupJidConfigured, type AppConfig } from './config.js';
import {
  getMonthTitle,
  getNextMonthYear,
  getSundaysForMonth,
  SundayOption,
} from './dateUtils.js';
import { normalizeJid, resolveCanonicalPlayerJid } from './playerService.js';
import type { MonthlyPollRow } from './supabase.js';

export const NOT_AVAILABLE_OPTION = 'Not Available';

export interface CreatePollResult {
  created: boolean;
  monthYear: string;
  poll: MonthlyPollRow;
}

/**
 * Maps selected poll option labels back to sorted ISO Sunday dates.
 * If both Sunday dates and "Not Available" are selected, Sunday dates take precedence.
 * If zero options are selected (voter unchecked everything), hasVoted is false.
 */
export function mapSelectedLabelsToDates(
  selectedLabels: string[],
  sundays: SundayOption[],
): { selectedDates: string[]; hasVoted: boolean } {
  if (selectedLabels.length === 0) {
    return { selectedDates: [], hasVoted: false };
  }

  const labelToIso = new Map(sundays.map((s) => [s.label, s.isoDate]));
  const isoDates = new Set<string>();

  for (const label of selectedLabels) {
    if (label === NOT_AVAILABLE_OPTION) continue;
    const iso = labelToIso.get(label);
    if (iso) {
      isoDates.add(iso);
    }
  }

  return {
    selectedDates: Array.from(isoDates).sort(),
    hasVoted: true,
  };
}

/**
 * Creates and sends the monthly Sunday availability poll if one does not already exist
 * for the target month_year.
 */
export async function createMonthlyPollIfNeeded(
  sock: WASocket,
  supabase: SupabaseClient,
  config: AppConfig,
  logger: Logger,
  options?: { monthYear?: string; force?: boolean },
): Promise<CreatePollResult> {
  assertGroupJidConfigured(config.whatsappGroupJid);
  const monthYear = options?.monthYear ?? getNextMonthYear(config.timezone);

  const { data: existing, error: fetchError } = await supabase
    .from('monthly_polls')
    .select('*')
    .eq('month_year', monthYear)
    .maybeSingle();

  if (fetchError) {
    throw new Error(`Failed to check existing monthly poll: ${fetchError.message}`);
  }

  if (existing && !options?.force) {
    logger.info({ monthYear, pollId: existing.id }, 'Monthly poll already exists; skipping');
    return { created: false, monthYear, poll: existing as MonthlyPollRow };
  }

  const sundays = getSundaysForMonth(monthYear);
  if (sundays.length === 0) {
    throw new Error(`No Sundays found for monthYear=${monthYear}`);
  }

  const optionLabels = [...sundays.map((s) => s.label), NOT_AVAILABLE_OPTION];
  const pollTitle = `${config.pollTitlePrefix} - ${getMonthTitle(monthYear)}`;

  const sentMsg = await sock.sendMessage(config.whatsappGroupJid, {
    poll: {
      name: pollTitle,
      values: optionLabels,
      selectableCount: 0,
    },
  });

  if (!sentMsg?.key?.id || !sentMsg.message) {
    throw new Error('WhatsApp did not return a valid poll creation message');
  }

  const pollMessageJson = JSON.parse(
    JSON.stringify(sentMsg.message, BufferJSON.replacer),
  ) as Record<string, unknown>;

  if (existing && options?.force) {
    const { data: updated, error: updateError } = await supabase
      .from('monthly_polls')
      .update({
        group_jid: config.whatsappGroupJid,
        poll_msg_id: sentMsg.key.id,
        poll_message_json: pollMessageJson,
      })
      .eq('id', existing.id)
      .select('*')
      .single();

    if (updateError) {
      throw new Error(`Failed to update forced monthly poll: ${updateError.message}`);
    }

    logger.info({ monthYear, pollMsgId: sentMsg.key.id }, 'Replaced monthly poll (forced)');
    return { created: true, monthYear, poll: updated as MonthlyPollRow };
  }

  const { data: inserted, error: insertError } = await supabase
    .from('monthly_polls')
    .insert({
      month_year: monthYear,
      group_jid: config.whatsappGroupJid,
      poll_msg_id: sentMsg.key.id,
      poll_message_json: pollMessageJson,
    })
    .select('*')
    .single();

  if (insertError) {
    throw new Error(`Failed to save monthly poll: ${insertError.message}`);
  }

  logger.info({ monthYear, pollMsgId: sentMsg.key.id, options: optionLabels }, 'Monthly poll created and saved');
  return { created: true, monthYear, poll: inserted as MonthlyPollRow };
}

/**
 * Fetches stored poll creation message from Supabase so Baileys can decrypt
 * incoming poll votes even after worker restarts.
 */
export async function getStoredPollMessageForBaileys(
  key: WAMessageKey,
  supabase: SupabaseClient,
  logger: Logger,
): Promise<proto.IMessage | undefined> {
  if (!key.id) return undefined;

  const { data, error } = await supabase
    .from('monthly_polls')
    .select('poll_message_json')
    .eq('poll_msg_id', key.id)
    .maybeSingle();

  if (error) {
    logger.warn({ error, msgId: key.id }, 'Failed to fetch poll_message_json in getMessage');
    return undefined;
  }

  if (!data?.poll_message_json) return undefined;

  return JSON.parse(
    JSON.stringify(data.poll_message_json),
    BufferJSON.reviver,
  ) as proto.IMessage;
}

/**
 * Processes Baileys `messages.update` events containing pollUpdates and persists
 * normalized votes into `poll_votes`.
 */
export async function handlePollUpdates(
  updates: WAMessageUpdate[],
  sock: WASocket,
  supabase: SupabaseClient,
  logger: Logger,
): Promise<void> {
  const meId = normalizeJid(sock.user?.id);

  for (const item of updates) {
    const pollUpdates = item.update?.pollUpdates;
    const pollMsgId = item.key?.id;
    if (!pollMsgId || !pollUpdates || pollUpdates.length === 0) {
      continue;
    }

    const { data: pollRow, error: pollError } = await supabase
      .from('monthly_polls')
      .select('*')
      .eq('poll_msg_id', pollMsgId)
      .maybeSingle();

    if (pollError) {
      logger.error({ error: pollError, pollMsgId }, 'Failed to look up monthly poll for vote update');
      continue;
    }

    if (!pollRow) {
      continue;
    }

    const poll = pollRow as MonthlyPollRow;
    const sundays = getSundaysForMonth(poll.month_year);
    const pollMessage = JSON.parse(
      JSON.stringify(poll.poll_message_json),
      BufferJSON.reviver,
    ) as proto.IMessage;

    for (const pollUpdate of pollUpdates) {
      if (!pollUpdate.vote) {
        logger.debug({ pollMsgId }, 'Skipping pollUpdate without decrypted vote payload');
        continue;
      }

      const rawVoterJid = getKeyAuthor(pollUpdate.pollUpdateMessageKey, meId);
      if (!rawVoterJid) continue;

      const playerJid = await resolveCanonicalPlayerJid(rawVoterJid, sock, supabase, logger);
      const aggregated = getAggregateVotesInPollMessage(
        {
          message: pollMessage,
          pollUpdates: [pollUpdate],
        },
        meId,
      );

      const selectedLabels = aggregated
        .filter((opt) => opt.voters.length > 0)
        .map((opt) => opt.name);

      const { selectedDates, hasVoted } = mapSelectedLabelsToDates(selectedLabels, sundays);

      const { error: upsertError } = await supabase.from('poll_votes').upsert(
        {
          poll_id: poll.id,
          player_jid: playerJid,
          selected_dates: selectedDates,
          has_voted: hasVoted,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'poll_id,player_jid' },
      );

      if (upsertError) {
        logger.error({ error: upsertError, pollId: poll.id, playerJid }, 'Failed to upsert poll vote');
      } else {
        logger.info(
          { monthYear: poll.month_year, playerJid, selectedDates, hasVoted },
          'Recorded poll vote',
        );
      }
    }
  }
}
