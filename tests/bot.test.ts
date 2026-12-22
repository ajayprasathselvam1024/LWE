import assert from 'node:assert/strict';
import test from 'node:test';
import { formatAvailabilityMessage } from '../src/availabilityService.js';
import { normalizeToPhoneJid } from '../src/config.js';
import {
  getMonthTitle,
  getNextMonthYear,
  getSundaysForMonth,
  getUpcomingSunday,
} from '../src/dateUtils.js';
import { mapSelectedLabelsToDates, NOT_AVAILABLE_OPTION } from '../src/pollService.js';
import { filterMissingVoters, formatReminderMessage } from '../src/reminderService.js';
import type { PlayerRow } from '../src/supabase.js';

test('getSundaysForMonth returns all Sundays in January 2027', () => {
  const sundays = getSundaysForMonth('2027-01');
  assert.deepEqual(sundays, [
    { isoDate: '2027-01-03', label: 'Jan 03' },
    { isoDate: '2027-01-10', label: 'Jan 10' },
    { isoDate: '2027-01-17', label: 'Jan 17' },
    { isoDate: '2027-01-24', label: 'Jan 24' },
    { isoDate: '2027-01-31', label: 'Jan 31' },
  ]);
});

test('getNextMonthYear rolls over December to January of next year in Asia/Kolkata', () => {
  // Dec 25, 2026 09:00 IST -> 03:30 UTC
  const dec25Ist = new Date('2026-12-25T03:30:00Z');
  assert.equal(getNextMonthYear('Asia/Kolkata', dec25Ist), '2027-01');
  assert.equal(getMonthTitle('2027-01'), 'January 2027');
});

test('getUpcomingSunday resolves across month boundaries in Asia/Kolkata', () => {
  // Wed Dec 30, 2026 10:00 IST -> upcoming Sunday is Jan 03, 2027
  const dec30Ist = new Date('2026-12-30T04:30:00Z');
  assert.deepEqual(getUpcomingSunday('Asia/Kolkata', dec30Ist), {
    isoDate: '2027-01-03',
    label: 'Jan 03',
    monthYear: '2027-01',
  });

  // Sat Dec 26, 2026 10:00 IST -> upcoming Sunday is Dec 27, 2026 (even after Dec 25 poll creation!)
  const dec26Ist = new Date('2026-12-26T04:30:00Z');
  assert.deepEqual(getUpcomingSunday('Asia/Kolkata', dec26Ist), {
    isoDate: '2026-12-27',
    label: 'Dec 27',
    monthYear: '2026-12',
  });
});

test('mapSelectedLabelsToDates handles dates, Not Available, combos, and un-voting', () => {
  const sundays = getSundaysForMonth('2027-01');

  assert.deepEqual(mapSelectedLabelsToDates(['Jan 17', 'Jan 03'], sundays), {
    selectedDates: ['2027-01-03', '2027-01-17'],
    hasVoted: true,
  });

  assert.deepEqual(mapSelectedLabelsToDates([NOT_AVAILABLE_OPTION], sundays), {
    selectedDates: [],
    hasVoted: true,
  });

  // Combo selection keeps valid Sunday dates
  assert.deepEqual(mapSelectedLabelsToDates(['Jan 10', NOT_AVAILABLE_OPTION], sundays), {
    selectedDates: ['2027-01-10'],
    hasVoted: true,
  });

  // Un-checking all options marks hasVoted=false
  assert.deepEqual(mapSelectedLabelsToDates([], sundays), {
    selectedDates: [],
    hasVoted: false,
  });
});

test('filterMissingVoters matches both phone_jid and lid', () => {
  const players: PlayerRow[] = [
    {
      id: '1',
      name: 'Ajay',
      phone_jid: '919876543210@s.whatsapp.net',
      lid: '11111@lid',
      is_active: true,
      created_at: '',
    },
    {
      id: '2',
      name: 'Aravindh',
      phone_jid: '919876543211@s.whatsapp.net',
      lid: '22222@lid',
      is_active: true,
      created_at: '',
    },
    {
      id: '3',
      name: 'Karthik',
      phone_jid: '919876543212@s.whatsapp.net',
      lid: null,
      is_active: true,
      created_at: '',
    },
  ];

  const voted = new Set(['919876543210@s.whatsapp.net', '22222@lid']);
  const missing = filterMissingVoters(players, voted);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].name, 'Karthik');

  const msg = formatReminderMessage(missing, '2027-01');
  assert.deepEqual(msg.mentions, ['919876543212@s.whatsapp.net']);
  assert.match(msg.text, /@919876543212/);
});

test('formatAvailabilityMessage formats Available Players only', () => {
  const text = formatAvailabilityMessage('Jan 03', ['Ajay', 'Aravindh']);
  assert.equal(
    text,
    '🏏 *Sunday Match Availability (Jan 03)*\nAvailable Players (2):\n1. Ajay\n2. Aravindh',
  );

  const empty = formatAvailabilityMessage('Jan 03', []);
  assert.equal(
    empty,
    '🏏 *Sunday Match Availability (Jan 03)*\nAvailable Players (0):\nNo players available yet.',
  );
});

test('normalizeToPhoneJid handles raw numbers and device-suffixed JIDs', () => {
  assert.equal(normalizeToPhoneJid('919876543210'), '919876543210@s.whatsapp.net');
  assert.equal(normalizeToPhoneJid('+91 98765 43210'), '919876543210@s.whatsapp.net');
  assert.equal(
    normalizeToPhoneJid('919876543210:12@s.whatsapp.net'),
    '919876543210@s.whatsapp.net',
  );
});
