-- Cricket Team WhatsApp Availability Automator
-- Run this migration in your Supabase SQL Editor

-- 1. Team Players
CREATE TABLE IF NOT EXISTS players (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  phone_jid TEXT UNIQUE NOT NULL, -- e.g. '919876543210@s.whatsapp.net'
  lid TEXT UNIQUE,                -- Optional WhatsApp Linked ID e.g. '12345678901234@lid'
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- 2. Monthly Polls
CREATE TABLE IF NOT EXISTS monthly_polls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  month_year TEXT UNIQUE NOT NULL, -- e.g. '2027-01'
  group_jid TEXT NOT NULL,
  poll_msg_id TEXT UNIQUE NOT NULL,
  poll_message_json JSONB NOT NULL, -- Required to decrypt incoming votes
  created_at TIMESTAMPTZ DEFAULT now()
);

-- 3. Poll Votes
CREATE TABLE IF NOT EXISTS poll_votes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  poll_id UUID REFERENCES monthly_polls(id) ON DELETE CASCADE,
  player_jid TEXT NOT NULL,
  selected_dates JSONB DEFAULT '[]'::jsonb, -- e.g. ["2027-01-03", "2027-01-10"]
  has_voted BOOLEAN DEFAULT true,
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(poll_id, player_jid)
);

-- 4. WhatsApp Auth State (Key-Value store for Baileys)
CREATE TABLE IF NOT EXISTS wa_auth_state (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Indexes for query efficiency
CREATE INDEX IF NOT EXISTS idx_players_active ON players(is_active);
CREATE INDEX IF NOT EXISTS idx_players_lid ON players(lid) WHERE lid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_poll_votes_poll_id ON poll_votes(poll_id);
CREATE INDEX IF NOT EXISTS idx_poll_votes_player_jid ON poll_votes(player_jid);
