import { jidNormalizedUser, WASocket } from '@whiskeysockets/baileys';
import { SupabaseClient } from '@supabase/supabase-js';
import type { Logger } from 'pino';
import type { PlayerRow } from './supabase.js';

export function normalizeJid(jid: string | undefined | null): string {
  if (!jid) return '';
  return jidNormalizedUser(jid);
}

export function isLidJid(jid: string): boolean {
  return jid.endsWith('@lid') || jid.endsWith('@hosted.lid');
}

export function isPnJid(jid: string): boolean {
  return jid.endsWith('@s.whatsapp.net');
}

export function formatPhoneFallbackName(jid: string): string {
  const user = jid.split('@')[0]?.split(':')[0] ?? jid;
  return user.startsWith('+') ? user : `+${user}`;
}

/**
 * Resolves a voter/participant JID (which may be @lid or @s.whatsapp.net)
 * to the canonical `players.phone_jid` when possible.
 */
export async function resolveCanonicalPlayerJid(
  rawJid: string,
  sock: WASocket | null,
  supabase: SupabaseClient,
  logger?: Logger,
): Promise<string> {
  const normalized = normalizeJid(rawJid);
  if (!normalized) return '';
  if (isPnJid(normalized)) return normalized;

  if (isLidJid(normalized)) {
    const { data: byLid } = await supabase
      .from('players')
      .select('phone_jid')
      .eq('lid', normalized)
      .maybeSingle();

    if (byLid?.phone_jid) {
      return byLid.phone_jid;
    }

    if (sock?.signalRepository?.lidMapping) {
      try {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(normalized);
        if (pn) {
          const normalizedPn = normalizeJid(pn);
          // Backfill players.lid if this player already exists by phone_jid
          await supabase
            .from('players')
            .update({ lid: normalized })
            .eq('phone_jid', normalizedPn)
            .is('lid', null);
          return normalizedPn;
        }
      } catch (err) {
        logger?.debug({ err, normalized }, 'LID to PN lookup failed');
      }
    }
  }

  return normalized;
}

export async function getActivePlayers(supabase: SupabaseClient): Promise<PlayerRow[]> {
  const { data, error } = await supabase
    .from('players')
    .select('*')
    .eq('is_active', true)
    .order('name', { ascending: true });

  if (error) {
    throw new Error(`Failed to fetch active players: ${error.message}`);
  }
  return (data ?? []) as PlayerRow[];
}

export async function getAllPlayers(supabase: SupabaseClient): Promise<PlayerRow[]> {
  const { data, error } = await supabase
    .from('players')
    .select('*')
    .order('name', { ascending: true });

  if (error) {
    throw new Error(`Failed to fetch players: ${error.message}`);
  }
  return (data ?? []) as PlayerRow[];
}

export interface SyncGroupPlayersResult {
  groupSubject: string;
  totalParticipants: number;
  insertedCount: number;
  lidUpdatedCount: number;
  skippedNoPhone: number;
}

/**
 * Reads WhatsApp group participants and upserts missing players + updates LID mappings.
 * Existing player custom names are preserved.
 */
export async function syncGroupPlayers(
  sock: WASocket,
  groupJid: string,
  supabase: SupabaseClient,
  logger: Logger,
): Promise<SyncGroupPlayersResult> {
  const metadata = await sock.groupMetadata(groupJid);
  const botPn = normalizeJid(sock.user?.id);
  const botLid = normalizeJid(sock.user?.lid);

  const existing = await getAllPlayers(supabase);
  const byPhone = new Map(existing.map((p) => [p.phone_jid, p]));

  let insertedCount = 0;
  let lidUpdatedCount = 0;
  let skippedNoPhone = 0;

  for (const participant of metadata.participants) {
    const rawId = normalizeJid(participant.id);
    const rawLid = normalizeJid(participant.lid) || (isLidJid(rawId) ? rawId : '');
    let phoneJid = normalizeJid(participant.phoneNumber) || (isPnJid(rawId) ? rawId : '');

    if (!phoneJid && rawLid && sock.signalRepository?.lidMapping) {
      try {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(rawLid);
        if (pn) phoneJid = normalizeJid(pn);
      } catch (err) {
        logger.debug({ err, rawLid }, 'Failed to resolve participant LID during sync');
      }
    }

    if (!phoneJid) {
      skippedNoPhone++;
      continue;
    }

    const isBotUser = (botPn && phoneJid === botPn) || (botLid && rawLid === botLid);
    const existingPlayer = byPhone.get(phoneJid);
    if (existingPlayer) {
      if (rawLid && existingPlayer.lid !== rawLid) {
        const { error } = await supabase
          .from('players')
          .update({ lid: rawLid })
          .eq('id', existingPlayer.id);
        if (!error) lidUpdatedCount++;
      }
      continue;
    }

    const displayName =
      participant.notify?.trim() ||
      participant.name?.trim() ||
      (isBotUser ? sock.user?.name?.trim() : undefined) ||
      formatPhoneFallbackName(phoneJid);

    const { error } = await supabase.from('players').insert({
      name: displayName,
      phone_jid: phoneJid,
      lid: rawLid || null,
      is_active: true,
    });

    if (error) {
      logger.warn({ error, phoneJid }, 'Failed to insert synced group participant');
    } else {
      insertedCount++;
    }
  }

  return {
    groupSubject: metadata.subject,
    totalParticipants: metadata.participants.length,
    insertedCount,
    lidUpdatedCount,
    skippedNoPhone,
  };
}
