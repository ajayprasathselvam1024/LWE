import { WASocket } from '@whiskeysockets/baileys';
import { SupabaseClient } from '@supabase/supabase-js';
import type { Logger } from 'pino';
import { assertGroupJidConfigured, type AppConfig } from './config.js';
import { getUpcomingSunday } from './dateUtils.js';
import { formatPhoneFallbackName, getAllPlayers, normalizeJid } from './playerService.js';
import type { PollVoteRow } from './supabase.js';

export interface AvailabilityResult {
  sent: boolean;
  reason?: string;
  sundayIsoDate: string;
  sundayLabel: string;
  availableCount: number;
}

/**
 * Formats the upcoming Sunday availability list (Available Players only).
 */
export function formatAvailabilityMessage(sundayLabel: string, availableNames: string[]): string {
  const header = `🏏 *Sunday Match Availability (${sundayLabel})*\nAvailable Players (${availableNames.length}):`;
  if (availableNames.length === 0) {
    return `${header}\nNo players available yet.`;
  }

  const lines = availableNames.map((name, idx) => `${idx + 1}. ${name}`);
  return `${header}\n${lines.join('\n')}`;
}

/**
 * Queries votes for the upcoming Sunday and posts the Available Players list
 * in the WhatsApp group.
 */
export async function postUpcomingSundayAvailability(
  sock: WASocket,
  supabase: SupabaseClient,
  config: AppConfig,
  logger: Logger,
  now: Date = new Date(),
): Promise<AvailabilityResult> {
  assertGroupJidConfigured(config.whatsappGroupJid);
  const upcomingSunday = getUpcomingSunday(config.timezone, now);

  const { data: poll, error: pollError } = await supabase
    .from('monthly_polls')
    .select('id, month_year')
    .eq('month_year', upcomingSunday.monthYear)
    .maybeSingle();

  if (pollError) {
    throw new Error(`Failed to fetch monthly poll for ${upcomingSunday.monthYear}: ${pollError.message}`);
  }

  if (!poll) {
    logger.warn(
      { monthYear: upcomingSunday.monthYear, sunday: upcomingSunday.isoDate },
      'No monthly poll found for upcoming Sunday; skipping availability list',
    );
    return {
      sent: false,
      reason: 'no_poll_found',
      sundayIsoDate: upcomingSunday.isoDate,
      sundayLabel: upcomingSunday.label,
      availableCount: 0,
    };
  }

  const [{ data: votes, error: votesError }, allPlayers] = await Promise.all([
    supabase
      .from('poll_votes')
      .select('player_jid, selected_dates, has_voted')
      .eq('poll_id', poll.id)
      .eq('has_voted', true),
    getAllPlayers(supabase),
  ]);

  if (votesError) {
    throw new Error(`Failed to fetch poll votes: ${votesError.message}`);
  }

  const playerByPhone = new Map(allPlayers.map((p) => [normalizeJid(p.phone_jid), p]));
  const playerByLid = new Map(
    allPlayers.filter((p) => p.lid).map((p) => [normalizeJid(p.lid!), p]),
  );

  const availableNames: string[] = [];
  const seenKeys = new Set<string>();

  for (const vote of (votes ?? []) as Array<Pick<PollVoteRow, 'player_jid' | 'selected_dates' | 'has_voted'>>) {
    const dates = Array.isArray(vote.selected_dates) ? vote.selected_dates : [];
    if (!dates.includes(upcomingSunday.isoDate)) continue;

    const normalizedVoter = normalizeJid(vote.player_jid);
    const player = playerByPhone.get(normalizedVoter) ?? playerByLid.get(normalizedVoter);

    // Respect inactive flag if the player exists in DB and was deactivated
    if (player && !player.is_active) continue;

    const dedupKey = player ? player.phone_jid : normalizedVoter;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    availableNames.push(player ? player.name : formatPhoneFallbackName(normalizedVoter));
  }

  availableNames.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));

  const text = formatAvailabilityMessage(upcomingSunday.label, availableNames);
  await sock.sendMessage(config.whatsappGroupJid, { text });

  logger.info(
    { sunday: upcomingSunday.isoDate, availableCount: availableNames.length },
    'Posted upcoming Sunday availability list',
  );

  return {
    sent: true,
    sundayIsoDate: upcomingSunday.isoDate,
    sundayLabel: upcomingSunday.label,
    availableCount: availableNames.length,
  };
}
