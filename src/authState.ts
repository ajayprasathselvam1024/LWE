import {
  AuthenticationCreds,
  AuthenticationState,
  BufferJSON,
  initAuthCreds,
  proto,
  SignalDataSet,
  SignalDataTypeMap,
  SignalKeyStore,
} from '@whiskeysockets/baileys';
import { SupabaseClient } from '@supabase/supabase-js';
import type { Logger } from 'pino';

const CREDS_KEY = 'creds';
const DB_BATCH_SIZE = 100;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function toDbJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

function fromDbJson<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver) as T;
}

function makeKey(type: keyof SignalDataTypeMap, id: string): string {
  return `${type}:${id}`;
}

export interface SupabaseAuthStateResult {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clearAuthState: () => Promise<void>;
}

/**
 * Custom Baileys AuthenticationState adapter backed by Supabase `wa_auth_state`.
 * Uses BufferJSON.replacer/reviver so session credentials survive container restarts.
 */
export async function useSupabaseAuthState(
  supabase: SupabaseClient,
  logger: Logger,
): Promise<SupabaseAuthStateResult> {
  let credsWriteQueue = Promise.resolve();

  const readKey = async <T>(key: string): Promise<T | null> => {
    const { data, error } = await supabase
      .from('wa_auth_state')
      .select('value')
      .eq('key', key)
      .maybeSingle();

    if (error) {
      logger.error({ error, key }, 'Failed to read auth key from Supabase');
      throw error;
    }

    if (!data?.value) return null;
    return fromDbJson<T>(data.value);
  };

  const writeKey = async (key: string, value: unknown): Promise<void> => {
    const { error } = await supabase.from('wa_auth_state').upsert(
      {
        key,
        value: toDbJson(value),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' },
    );

    if (error) {
      logger.error({ error, key }, 'Failed to write auth key to Supabase');
      throw error;
    }
  };

  const existingCreds = await readKey<AuthenticationCreds>(CREDS_KEY);
  const creds: AuthenticationCreds = existingCreds ?? initAuthCreds();

  if (!existingCreds) {
    await writeKey(CREDS_KEY, creds);
  }

  const keys: SignalKeyStore = {
    get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
      const result: { [id: string]: SignalDataTypeMap[T] } = {};
      if (ids.length === 0) return result;

      const dbKeys = ids.map((id) => makeKey(type, id));
      const rows: Array<{ key: string; value: unknown }> = [];

      // Chunk .in() queries so large key batches (e.g. lid-mapping sync) never exceed PostgREST URL/header limits
      for (const batch of chunkArray(dbKeys, DB_BATCH_SIZE)) {
        const { data, error } = await supabase
          .from('wa_auth_state')
          .select('key, value')
          .in('key', batch);

        if (error) {
          logger.error({ error, type, count: batch.length }, 'Failed to fetch auth keys from Supabase');
          throw error;
        }
        if (data) {
          rows.push(...data);
        }
      }

      const prefix = `${type}:`;
      for (const row of rows) {
        const id = row.key.startsWith(prefix) ? row.key.slice(prefix.length) : row.key;
        let parsed = fromDbJson<SignalDataTypeMap[T]>(row.value);
        if (type === 'app-state-sync-key' && parsed) {
          parsed = proto.Message.AppStateSyncKeyData.fromObject(
            parsed as Record<string, unknown>,
          ) as unknown as SignalDataTypeMap[T];
        }
        if (parsed !== null && parsed !== undefined) {
          result[id] = parsed;
        }
      }

      return result;
    },

    set: async (data: SignalDataSet) => {
      const upserts: Array<{ key: string; value: unknown; updated_at: string }> = [];
      const deletions: string[] = [];
      const now = new Date().toISOString();

      for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
        const entries = data[category];
        if (!entries) continue;

        for (const id of Object.keys(entries)) {
          const val = entries[id];
          const dbKey = makeKey(category, id);
          if (val !== null && val !== undefined) {
            upserts.push({
              key: dbKey,
              value: toDbJson(val),
              updated_at: now,
            });
          } else {
            deletions.push(dbKey);
          }
        }
      }

      for (const batch of chunkArray(upserts, DB_BATCH_SIZE)) {
        const { error } = await supabase
          .from('wa_auth_state')
          .upsert(batch, { onConflict: 'key' });
        if (error) {
          logger.error({ error, count: batch.length }, 'Failed to upsert signal keys in Supabase');
          throw error;
        }
      }

      for (const batch of chunkArray(deletions, DB_BATCH_SIZE)) {
        const { error } = await supabase
          .from('wa_auth_state')
          .delete()
          .in('key', batch);
        if (error) {
          logger.error({ error, count: batch.length }, 'Failed to delete signal keys in Supabase');
          throw error;
        }
      }
    },

    clear: async () => {
      const { error } = await supabase
        .from('wa_auth_state')
        .delete()
        .neq('key', CREDS_KEY);
      if (error) {
        logger.error({ error }, 'Failed to clear signal keys in Supabase');
        throw error;
      }
    },

    list: async function* <T extends keyof SignalDataTypeMap>(type: T) {
      const prefix = `${type}:`;
      const { data, error } = await supabase
        .from('wa_auth_state')
        .select('key, value')
        .like('key', `${prefix}%`);

      if (error) {
        logger.error({ error, type }, 'Failed to list signal keys from Supabase');
        throw error;
      }

      for (const row of data ?? []) {
        const id = row.key.slice(prefix.length);
        let parsed = fromDbJson<SignalDataTypeMap[T]>(row.value);
        if (type === 'app-state-sync-key' && parsed) {
          parsed = proto.Message.AppStateSyncKeyData.fromObject(
            parsed as Record<string, unknown>,
          ) as unknown as SignalDataTypeMap[T];
        }
        if (parsed !== null && parsed !== undefined) {
          yield [id, parsed] as const;
        }
      }
    },

    listIds: async function* <T extends keyof SignalDataTypeMap>(type: T) {
      const prefix = `${type}:`;
      const { data, error } = await supabase
        .from('wa_auth_state')
        .select('key')
        .like('key', `${prefix}%`);

      if (error) {
        logger.error({ error, type }, 'Failed to list signal key ids from Supabase');
        throw error;
      }

      for (const row of data ?? []) {
        yield row.key.slice(prefix.length);
      }
    },
  };

  const saveCreds = async (): Promise<void> => {
    credsWriteQueue = credsWriteQueue
      .then(() => writeKey(CREDS_KEY, creds))
      .catch((err) => {
        logger.error({ err }, 'Queued saveCreds failed');
      });
    await credsWriteQueue;
  };

  const clearAuthState = async (): Promise<void> => {
    const { error } = await supabase.from('wa_auth_state').delete().neq('key', '');
    if (error) {
      logger.error({ error }, 'Failed to wipe wa_auth_state');
      throw error;
    }
  };

  return {
    state: { creds, keys },
    saveCreds,
    clearAuthState,
  };
}
