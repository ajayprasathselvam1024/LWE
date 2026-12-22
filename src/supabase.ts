import { createClient, SupabaseClient } from '@supabase/supabase-js';
import WebSocket from 'ws';

// @supabase/supabase-js >=2.121 expects global WebSocket (native in Node 22+, polyfilled on Node 20)
if (typeof globalThis.WebSocket === 'undefined') {
  globalThis.WebSocket = WebSocket as unknown as typeof globalThis.WebSocket;
}

export interface PlayerRow {
  id: string;
  name: string;
  phone_jid: string;
  lid: string | null;
  is_active: boolean;
  created_at: string;
}

export interface MonthlyPollRow {
  id: string;
  month_year: string;
  group_jid: string;
  poll_msg_id: string;
  poll_message_json: Record<string, unknown>;
  created_at: string;
}

export interface PollVoteRow {
  id: string;
  poll_id: string;
  player_jid: string;
  selected_dates: string[];
  has_voted: boolean;
  updated_at: string;
}

export interface WaAuthStateRow {
  key: string;
  value: unknown;
  updated_at: string;
}

export function createSupabaseClient(url: string, serviceRoleKey: string): SupabaseClient {
  return createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

/**
 * Performs a lightweight query to verify database connectivity and prevent
 * Supabase free-tier project inactivity pauses.
 */
export async function checkSupabaseHealth(supabase: SupabaseClient): Promise<boolean> {
  const { error } = await supabase.from('monthly_polls').select('id').limit(1);
  return !error;
}
