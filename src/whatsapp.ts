import { Boom } from '@hapi/boom';
import makeWASocket, {
  DisconnectReason,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  proto,
  WASocket,
} from '@whiskeysockets/baileys';
import { SupabaseClient } from '@supabase/supabase-js';
import type { Logger } from 'pino';
import qrcodeTerminal from 'qrcode-terminal';
import { useSupabaseAuthState } from './authState.js';
import { postUpcomingSundayAvailability } from './availabilityService.js';
import { isGroupJidConfigured, type AppConfig } from './config.js';
import { normalizeJid, resolveCanonicalPlayerJid, syncGroupPlayers } from './playerService.js';
import {
  createMonthlyPollIfNeeded,
  getStoredPollMessageForBaileys,
  handlePollUpdates,
} from './pollService.js';
import { sendNonVoterReminder } from './reminderService.js';

export type WaConnectionStatus = 'connecting' | 'qr' | 'open' | 'disconnected' | 'logged_out';

export class WhatsAppClientManager {
  private sock: WASocket | null = null;
  private status: WaConnectionStatus = 'connecting';
  private latestQr: string | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly supabase: SupabaseClient,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  public getSocket(): WASocket | null {
    return this.sock;
  }

  public getStatus(): WaConnectionStatus {
    return this.status;
  }

  public getLatestQr(): string | null {
    return this.latestQr;
  }

  public isConnected(): boolean {
    return this.status === 'open' && this.sock !== null;
  }

  /**
   * Waits up to `timeoutMs` for an active WhatsApp socket (useful when a cron fires
   * during a brief transient reconnect).
   */
  public async waitForConnectedSocket(timeoutMs = 30_000): Promise<WASocket> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.status === 'open' && this.sock) {
        return this.sock;
      }
      if (this.status === 'logged_out' || this.stopped) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`WhatsApp socket is not connected (status=${this.status})`);
  }

  public async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // ignore close errors during shutdown
      }
      this.sock = null;
    }
    this.status = 'disconnected';
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;

    this.status = 'connecting';
    const { state, saveCreds, clearAuthState } = await useSupabaseAuthState(
      this.supabase,
      this.logger,
    );

    let version: [number, number, number] | undefined;
    try {
      const latest = await fetchLatestWaWebVersion();
      if (!latest.error) {
        version = latest.version;
      }
    } catch (err) {
      this.logger.warn({ err }, 'Could not fetch latest WA Web version; using Baileys default');
    }

    const baileysLogger = this.logger.child({ module: 'baileys' });
    baileysLogger.level = process.env.BAILEYS_LOG_LEVEL || 'warn';

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
      },
      logger: baileysLogger,
      browser: ['Cricket Availability Bot', 'Chrome', '1.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async (key) => getStoredPollMessageForBaileys(key, this.supabase, this.logger),
    });

    this.sock = sock;

    sock.ev.on('creds.update', async () => {
      await saveCreds();
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.status = 'qr';
        this.latestQr = qr;
        this.logger.info('Scan the QR code below with WhatsApp (Linked Devices):');
        qrcodeTerminal.generate(qr, { small: true });
      }

      if (connection === 'open') {
        this.status = 'open';
        this.latestQr = null;
        this.reconnectAttempts = 0;
        this.logger.info({ user: sock.user?.id }, 'Connected to WhatsApp');
      }

      if (connection === 'close') {
        this.latestQr = null;
        const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        if (isLoggedOut) {
          this.status = 'logged_out';
          this.logger.error(
            'WhatsApp session logged out (DisconnectReason.loggedOut). Clearing auth state; restart service and scan a new QR code.',
          );
          try {
            await clearAuthState();
          } catch (err) {
            this.logger.error({ err }, 'Failed to clear auth state after logout');
          }
          return;
        }

        this.status = 'disconnected';
        if (this.stopped) return;

        this.reconnectAttempts += 1;
        const delayMs = Math.min(2000 * Math.pow(2, this.reconnectAttempts - 1), 30_000);
        this.logger.warn(
          { statusCode, attempt: this.reconnectAttempts, delayMs },
          'WhatsApp disconnected; scheduling reconnect',
        );

        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
        }
        this.reconnectTimer = setTimeout(() => {
          this.connect().catch((err) => {
            this.logger.error({ err }, 'Reconnect attempt failed');
          });
        }, delayMs);
      }
    });

    sock.ev.on('messages.update', async (updates) => {
      try {
        await handlePollUpdates(updates, sock, this.supabase, this.logger);
      } catch (err) {
        this.logger.error({ err }, 'Error handling messages.update poll votes');
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        try {
          await this.handleAdminCommand(msg, sock);
        } catch (err) {
          this.logger.error({ err, msgId: msg.key?.id }, 'Failed to process incoming message');
        }
      }
    });
  }

  private async isAuthorizedAdmin(msg: proto.IWebMessageInfo, sock: WASocket): Promise<boolean> {
    if (msg.key?.fromMe) return true;
    if (this.config.adminJids.length === 0) return false;

    const rawSender = msg.key?.participant || msg.key?.remoteJid;
    if (!rawSender) return false;

    const canonical = await resolveCanonicalPlayerJid(rawSender, sock, this.supabase, this.logger);
    const normalizedRaw = normalizeJid(rawSender);
    return (
      this.config.adminJids.includes(canonical) ||
      this.config.adminJids.includes(normalizedRaw)
    );
  }

  private async handleAdminCommand(msg: proto.IWebMessageInfo, sock: WASocket): Promise<void> {
    const text =
      msg.message?.conversation ||
      msg.message?.extendedTextMessage?.text ||
      '';
    const trimmed = text.trim();
    if (!trimmed.startsWith('!')) return;

    const replyJid = msg.key?.remoteJid;
    if (!replyJid) return;

    const authorized = await this.isAuthorizedAdmin(msg, sock);
    if (!authorized) return;

    const [cmdRaw, ...args] = trimmed.split(/\s+/);
    const cmd = cmdRaw.toLowerCase();

    if (cmd === '!groupid') {
      await sock.sendMessage(replyJid, {
        text: `Group JID: \`${replyJid}\``,
      });
      return;
    }

    if (cmd === '!syncplayers') {
      const targetGroup = isGroupJidConfigured(this.config.whatsappGroupJid)
        ? this.config.whatsappGroupJid
        : replyJid.endsWith('@g.us')
          ? replyJid
          : '';
      if (!targetGroup) {
        await sock.sendMessage(replyJid, {
          text: '⚠️ WHATSAPP_GROUP_JID is not set. Run `!syncplayers` inside your cricket group or set WHATSAPP_GROUP_JID.',
        });
        return;
      }
      const res = await syncGroupPlayers(sock, targetGroup, this.supabase, this.logger);
      await sock.sendMessage(replyJid, {
        text: [
          `✅ *Synced Group Players (${res.groupSubject})*`,
          `• Total participants: ${res.totalParticipants}`,
          `• New players added: ${res.insertedCount}`,
          `• LIDs updated: ${res.lidUpdatedCount}`,
          `• Skipped (no phone number): ${res.skippedNoPhone}`,
        ].join('\n'),
      });
      return;
    }

    if (cmd === '!poll') {
      const force = args.includes('force');
      const monthArg = args.find((a) => /^\d{4}-\d{2}$/.test(a));
      const res = await createMonthlyPollIfNeeded(sock, this.supabase, this.config, this.logger, {
        monthYear: monthArg,
        force,
      });
      await sock.sendMessage(replyJid, {
        text: res.created
          ? `✅ Poll posted for *${res.monthYear}*.`
          : `ℹ️ Poll already exists for *${res.monthYear}* (use \`!poll force\` to repost).`,
      });
      return;
    }

    if (cmd === '!remind') {
      const monthArg = args.find((a) => /^\d{4}-\d{2}$/.test(a));
      const res = await sendNonVoterReminder(
        sock,
        this.supabase,
        this.config,
        this.logger,
        new Date(),
        monthArg,
      );
      if (!res.sent) {
        await sock.sendMessage(replyJid, {
          text: `ℹ️ Reminder skipped (${res.reason ?? 'none'}).`,
        });
      }
      return;
    }

    if (cmd === '!list') {
      const res = await postUpcomingSundayAvailability(sock, this.supabase, this.config, this.logger);
      if (!res.sent) {
        await sock.sendMessage(replyJid, {
          text: `ℹ️ Availability list skipped (${res.reason ?? 'none'}) for ${res.sundayIsoDate}.`,
        });
      }
    }
  }
}
