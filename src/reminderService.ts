import { WASocket } from '@whiskeysockets/baileys';
import { SupabaseClient } from '@supabase/supabase-js';
import type { Logger } from 'pino';
import { assertGroupJidConfigured, type AppConfig } from './config.js';
import {
  getCurrentMonthYear,
  getMonthTitle,
  getNextMonthYear,
  getUpcomingSunday,
} from './dateUtils.js';
import { getActivePlayers, normalizeJid } from './playerService.js';
import type { MonthlyPollRow, PlayerRow } from './supabase.js';

export interface ReminderResult {
  sent: boolean;
  reason?: string;
  monthYear?: string;
  missingCount: number;
}

/**
 * Selects the target monthly poll for non-voter reminders:
 * 1. Upcoming month's poll (active from 25th onward)
 * 2. Upcoming Sunday's month poll
 * 3. Current month's poll
 * 4. Most recently created poll
 */
export async function getReminderTargetPoll(
  supabase: SupabaseClient,
  timezone: string,
  now: Date = new Date(),
): Promise<MonthlyPollRow | null> {
  const candidates = Array.from(
    new Set([
      getNextMonthYear(timezone, now),
      getUpcomingSunday(timezone, now).monthYear,
      getCurrentMonthYear(timezone, now),
    ]),
  );

  for (const monthYear of candidates) {
    const { data, error } = await supabase
      .from('monthly_polls')
      .select('*')
      .eq('month_year', monthYear)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to fetch reminder target poll (${monthYear}): ${error.message}`);
    }
    if (data) return data as MonthlyPollRow;
  }

  const { data: latest, error: latestError } = await supabase
    .from('monthly_polls')
    .select('*')
    .order('month_year', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (latestError) {
    throw new Error(`Failed to fetch latest monthly poll: ${latestError.message}`);
  }

  return (latest as MonthlyPollRow) ?? null;
}

export function filterMissingVoters(
  players: PlayerRow[],
  votedJids: Set<string>,
): PlayerRow[] {
  return players.filter((player) => {
    const phone = normalizeJid(player.phone_jid);
    const lid = normalizeJid(player.lid);
    return !votedJids.has(phone) && (!lid || !votedJids.has(lid));
  });
}

export function formatReminderMessage(
  missingPlayers: PlayerRow[],
  monthYear: string,
): { text: string; mentions: string[] } {
  const mentions = missingPlayers.map((p) => p.phone_jid);
  const tagLines = missingPlayers
    .map((p) => {
      const userDigits = p.phone_jid.split('@')[0]?.split(':')[0] ?? p.name;
      return `• @${userDigits}`;
    })
    .join('\n');

  const text = [
    `⏰ *Poll Reminder — ${getMonthTitle(monthYear)}*`,
    '',
    `Please cast your vote in the Sunday availability poll:`,
    tagLines,
  ].join('\n');

  return { text, mentions };
}

/**
 * Checks active players who haven't voted in the target monthly poll and sends
 * a group message tagging them via native WhatsApp @mentions.
 */
export async function sendNonVoterReminder(
  sock: WASocket,
  supabase: SupabaseClient,
  config: AppConfig,
  logger: Logger,
  now: Date = new Date(),
  monthYearOverride?: string,
): Promise<ReminderResult> {
  assertGroupJidConfigured(config.whatsappGroupJid);
  let targetPoll: MonthlyPollRow | null = null;
  if (monthYearOverride) {
    const { data, error } = await supabase
      .from('monthly_polls')
      .select('*')
      .eq('month_year', monthYearOverride)
      .maybeSingle();
    if (error) {
      throw new Error(`Failed to fetch monthly poll (${monthYearOverride}): ${error.message}`);
    }
    targetPoll = (data as MonthlyPollRow) ?? null;
  } else {
    targetPoll = await getReminderTargetPoll(supabase, config.timezone, now);
  }
  if (!targetPoll) {
    logger.warn('No monthly poll found for non-voter reminder');
    return { sent: false, reason: 'no_poll_found', missingCount: 0 };
  }

  const activePlayers = await getActivePlayers(supabase);
  if (activePlayers.length === 0) {
    logger.info('No active players configured; skipping reminder');
    return { sent: false, reason: 'no_active_players', monthYear: targetPoll.month_year, missingCount: 0 };
  }

  const { data: votes, error: votesError } = await supabase
    .from('poll_votes')
    .select('player_jid')
    .eq('poll_id', targetPoll.id)
    .eq('has_voted', true);

  if (votesError) {
    throw new Error(`Failed to fetch poll votes for reminder: ${votesError.message}`);
  }

  const votedJids = new Set((votes ?? []).map((v) => normalizeJid(v.player_jid)));
  const missingPlayers = filterMissingVoters(activePlayers, votedJids);

  if (missingPlayers.length === 0) {
    logger.info({ monthYear: targetPoll.month_year }, 'All active players have voted; skipping reminder');
    return { sent: false, reason: 'all_voted', monthYear: targetPoll.month_year, missingCount: 0 };
  }

  const { text, mentions } = formatReminderMessage(missingPlayers, targetPoll.month_year);

  await sock.sendMessage(config.whatsappGroupJid, {
    text,
    mentions,
  });

  logger.info(
    { monthYear: targetPoll.month_year, missingCount: missingPlayers.length },
    'Sent non-voter reminder',
  );

  return {
    sent: true,
    monthYear: targetPoll.month_year,
    missingCount: missingPlayers.length,
  };
}
