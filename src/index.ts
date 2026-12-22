import express, { Request, Response } from 'express';
import pino from 'pino';
import QRCode from 'qrcode';
import { postUpcomingSundayAvailability } from './availabilityService.js';
import { loadConfig } from './config.js';
import { setupCronJobs } from './cron.js';
import { syncGroupPlayers } from './playerService.js';
import { createMonthlyPollIfNeeded } from './pollService.js';
import { sendNonVoterReminder } from './reminderService.js';
import { checkSupabaseHealth, createSupabaseClient } from './supabase.js';
import { WhatsAppClientManager } from './whatsapp.js';

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
});

function hasValidAdminToken(req: Request, expectedSecret: string | undefined): boolean {
  if (!expectedSecret) return false;
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ') && authHeader.slice(7) === expectedSecret) {
    return true;
  }
  const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
  return queryToken === expectedSecret;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const supabase = createSupabaseClient(config.supabaseUrl, config.supabaseServiceRoleKey);
  const waManager = new WhatsAppClientManager(supabase, config, logger);

  const app = express();
  app.use(express.json());

  app.get('/health', async (_req: Request, res: Response) => {
    const dbOk = await checkSupabaseHealth(supabase).catch(() => false);
    res.status(200).json({
      status: 'ok',
      whatsapp: waManager.getStatus(),
      db: dbOk ? 'ok' : 'error',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/qr', async (req: Request, res: Response) => {
    if (!config.adminSecret) {
      res.status(404).send('QR web endpoint is disabled (set ADMIN_SECRET to enable).');
      return;
    }
    if (!hasValidAdminToken(req, config.adminSecret)) {
      res.status(401).send('Unauthorized');
      return;
    }

    if (waManager.isConnected()) {
      res.status(200).send('<html><body><h2>WhatsApp is already connected ✅</h2></body></html>');
      return;
    }

    const qr = waManager.getLatestQr();
    if (!qr) {
      res.status(200).send(
        '<html><head><meta http-equiv="refresh" content="5"></head><body><h3>Waiting for QR code... refreshing in 5s</h3></body></html>',
      );
      return;
    }

    const svg = await QRCode.toString(qr, { type: 'svg', width: 320, margin: 2 });
    res.status(200).send(
      `<html><head><meta http-equiv="refresh" content="15"><title>WhatsApp QR</title></head>` +
        `<body style="font-family:sans-serif;text-align:center;padding:32px">` +
        `<h2>Scan with WhatsApp → Linked Devices</h2>` +
        `<div style="display:inline-block;padding:16px;background:#fff;border:1px solid #ddd">${svg}</div>` +
        `<p>Page refreshes every 15s until connected.</p></body></html>`,
    );
  });

  app.get('/admin/groups', async (req: Request, res: Response) => {
    if (!hasValidAdminToken(req, config.adminSecret)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      const sock = await waManager.waitForConnectedSocket(5000);
      const groupsMap = await sock.groupFetchAllParticipating();
      const groups = Object.values(groupsMap)
        .map((g) => ({
          jid: g.id,
          name: g.subject,
          participantsCount: g.participants?.length ?? 0,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      res.json({ groups });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/admin/poll', async (req: Request, res: Response) => {
    if (!hasValidAdminToken(req, config.adminSecret)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      const sock = await waManager.waitForConnectedSocket(5000);
      const result = await createMonthlyPollIfNeeded(sock, supabase, config, logger, {
        monthYear: typeof req.body?.monthYear === 'string' ? req.body.monthYear : undefined,
        force: req.body?.force === true,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/admin/remind', async (req: Request, res: Response) => {
    if (!hasValidAdminToken(req, config.adminSecret)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      const sock = await waManager.waitForConnectedSocket(5000);
      const monthYear = typeof req.body?.monthYear === 'string' ? req.body.monthYear : undefined;
      const result = await sendNonVoterReminder(sock, supabase, config, logger, new Date(), monthYear);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/admin/list', async (req: Request, res: Response) => {
    if (!hasValidAdminToken(req, config.adminSecret)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      const sock = await waManager.waitForConnectedSocket(5000);
      const result = await postUpcomingSundayAvailability(sock, supabase, config, logger);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/admin/sync', async (req: Request, res: Response) => {
    if (!hasValidAdminToken(req, config.adminSecret)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      const sock = await waManager.waitForConnectedSocket(5000);
      const result = await syncGroupPlayers(sock, config.whatsappGroupJid, supabase, logger);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  const server = app.listen(config.port, () => {
    logger.info({ port: config.port }, 'HTTP server listening');
  });

  await waManager.start();
  const tasks = setupCronJobs(waManager, supabase, config, logger);

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down gracefully');
    for (const task of tasks) {
      await task.stop();
    }
    await waManager.stop();
    server.close(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Fatal startup error');
  process.exit(1);
});
