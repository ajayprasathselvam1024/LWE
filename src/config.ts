import dotenv from 'dotenv';

dotenv.config();

/**
 * Normalizes a phone number or JID into a standard WhatsApp user JID.
 */
export function normalizeToPhoneJid(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  if (trimmed.includes('@')) {
    // Strip device suffix like :12 if present before @
    const [userPart, domainPart] = trimmed.split('@');
    const cleanUser = userPart.split(':')[0];
    return `${cleanUser}@${domainPart}`;
  }
  const digits = trimmed.replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : '';
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export interface AppConfig {
  port: number;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  whatsappGroupJid: string;
  timezone: string;
  adminJids: string[];
  adminSecret: string | undefined;
  pollTitlePrefix: string;
}

export function isGroupJidConfigured(groupJid: string): boolean {
  return Boolean(groupJid && !groupJid.startsWith('PENDING_') && groupJid.endsWith('@g.us'));
}

export function assertGroupJidConfigured(groupJid: string): void {
  if (!isGroupJidConfigured(groupJid)) {
    throw new Error(
      'WHATSAPP_GROUP_JID is not configured yet. Send !groupid inside your WhatsApp group and update WHATSAPP_GROUP_JID in .env / Render.',
    );
  }
}

export function loadConfig(): AppConfig {
  const portRaw = process.env.PORT?.trim();
  const port = portRaw ? Number(portRaw) : 3000;
  if (!Number.isFinite(port) || port <= 0) {
    throw new Error(`Invalid PORT environment variable: ${portRaw}`);
  }

  const adminRaw = process.env.ADMIN_JIDS?.trim() ?? '';
  const adminJids = adminRaw
    .split(',')
    .map(normalizeToPhoneJid)
    .filter(Boolean);

  return {
    port,
    supabaseUrl: requireEnv('SUPABASE_URL'),
    supabaseServiceRoleKey: requireEnv('SUPABASE_SERVICE_ROLE_KEY'),
    whatsappGroupJid: process.env.WHATSAPP_GROUP_JID?.trim() || 'PENDING_GROUP_JID@g.us',
    timezone: process.env.TIMEZONE?.trim() || 'Asia/Kolkata',
    adminJids,
    adminSecret: process.env.ADMIN_SECRET?.trim() || undefined,
    pollTitlePrefix: process.env.POLL_TITLE_PREFIX?.trim() || '🏏 Sunday Availability',
  };
}
