import cron, { ScheduledTask } from 'node-cron';
import { SupabaseClient } from '@supabase/supabase-js';
import type { Logger } from 'pino';
import { postUpcomingSundayAvailability } from './availabilityService.js';
import type { AppConfig } from './config.js';
import { createMonthlyPollIfNeeded } from './pollService.js';
import { sendNonVoterReminder } from './reminderService.js';
import type { WhatsAppClientManager } from './whatsapp.js';

export function setupCronJobs(
  waManager: WhatsAppClientManager,
  supabase: SupabaseClient,
  config: AppConfig,
  logger: Logger,
): ScheduledTask[] {
  const tz = config.timezone;

  const monthlyPollTask = cron.schedule(
    '0 9 25 * *',
    async () => {
      logger.info('Cron triggered: monthly availability poll (25th 9:00 AM)');
      try {
        const sock = await waManager.waitForConnectedSocket();
        await createMonthlyPollIfNeeded(sock, supabase, config, logger);
      } catch (err) {
        logger.error({ err }, 'Monthly poll cron job failed');
      }
    },
    { timezone: tz, name: 'monthly-poll', noOverlap: true },
  );

  const monthEndReminderTask = cron.schedule(
    '0 19 27,29 * *',
    async () => {
      logger.info('Cron triggered: month-end non-voter reminder (27th/29th 7:00 PM)');
      try {
        const sock = await waManager.waitForConnectedSocket();
        await sendNonVoterReminder(sock, supabase, config, logger);
      } catch (err) {
        logger.error({ err }, 'Month-end reminder cron job failed');
      }
    },
    { timezone: tz, name: 'month-end-reminder', noOverlap: true },
  );

  const tuesdayReminderTask = cron.schedule(
    '0 19 * * 2',
    async () => {
      logger.info('Cron triggered: Tuesday non-voter reminder (7:00 PM)');
      try {
        const sock = await waManager.waitForConnectedSocket();
        await sendNonVoterReminder(sock, supabase, config, logger);
      } catch (err) {
        logger.error({ err }, 'Tuesday reminder cron job failed');
      }
    },
    { timezone: tz, name: 'tuesday-reminder', noOverlap: true },
  );

  const weeklyAvailabilityTask = cron.schedule(
    '0 10 * * 3-6',
    async () => {
      logger.info('Cron triggered: Wed-Sat upcoming Sunday availability list (10:00 AM)');
      try {
        const sock = await waManager.waitForConnectedSocket();
        await postUpcomingSundayAvailability(sock, supabase, config, logger);
      } catch (err) {
        logger.error({ err }, 'Weekly availability cron job failed');
      }
    },
    { timezone: tz, name: 'weekly-availability', noOverlap: true },
  );

  logger.info(
    {
      timezone: tz,
      schedules: [
        '0 9 25 * * (monthly poll)',
        '0 19 27,29 * * (month-end reminder)',
        '0 19 * * 2 (Tuesday reminder)',
        '0 10 * * 3-6 (Wed-Sat availability list)',
      ],
    },
    'Cron jobs initialized',
  );

  return [
    monthlyPollTask,
    monthEndReminderTask,
    tuesdayReminderTask,
    weeklyAvailabilityTask,
  ];
}
