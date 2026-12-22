# Cricket Team WhatsApp Availability Automator

Automated WhatsApp group bot powered by Node.js, TypeScript, `@whiskeysockets/baileys`, `node-cron`, and Supabase (PostgreSQL).

## 100% Free Always-On Stack
* **Database & Session Storage:** [Supabase](https://supabase.com/) Free Tier (PostgreSQL)
* **Worker Hosting:** [Render](https://render.com/) Free Web Service (750 hrs/month = 24/7 for 1 service, no credit card required)
* **Keep-Alive Pinger (keeps Render + Supabase awake 24/7):** [UptimeRobot](https://uptimerobot.com/) Free (HTTP monitor pinging `GET /health` every 5 minutes)

*(Note: Baileys requires a persistent WebSocket connection to WhatsApp Web, so the worker cannot run on Vercel serverless functions.)*

---

## Features
* **Persistent WhatsApp Session (`wa_auth_state`):** Credentials & Signal keys are stored in Supabase using `BufferJSON`, surviving restarts/redeploys without re-scanning QR codes.
* **Monthly Availability Poll (25th, 9:00 AM IST):** Idempotently posts a multi-select native WhatsApp poll with all Sundays of the *next* month + `"Not Available"`.
* **Real-Time Vote Tracking (`messages.update`):** Decrypts incoming poll votes (including `@lid` ↔ `@s.whatsapp.net` resolution) and stores normalized ISO dates in `poll_votes`.
* **Non-Voter Tagging Reminders (27th, 29th & Every Tuesday, 7:00 PM IST):** `@mentions` active players who haven't voted yet.
* **Weekly Availability List (Wed–Sat, 10:00 AM IST):** Posts the upcoming Sunday's **Available Players** numbered list.
* **Admin WhatsApp Commands:** `!groupid`, `!syncplayers`, `!poll`, `!remind`, `!list` (restricted to `ADMIN_JIDS` or bot's own number).

---

## Quick Setup Guide

### 1. Supabase Setup (Free)
1. Create a free project at [supabase.com](https://supabase.com/).
2. Open **SQL Editor** and run [`supabase/migrations/001_initial_schema.sql`](supabase/migrations/001_initial_schema.sql).
3. From **Project Settings → API**, copy:
   * **Project URL** (`SUPABASE_URL`)
   * **`service_role` key** (`SUPABASE_SERVICE_ROLE_KEY`)

### 2. Local Test Run
```bash
npm install
cp .env.example .env
# Fill SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ADMIN_JIDS, ADMIN_SECRET
# (Temporarily put any dummy value for WHATSAPP_GROUP_JID if you don't know it yet)
npm run dev
```
1. Scan the terminal QR code (or open `http://localhost:3000/qr?token=YOUR_ADMIN_SECRET`).
2. In your Cricket WhatsApp group, send `!groupid` from your admin number to get `120363xxxxxxxxx@g.us`.
3. Update `WHATSAPP_GROUP_JID` in `.env`, restart, and send `!syncplayers` to load all group members into the `players` table.

### 3. Deploy Free 24/7 on Render + UptimeRobot
1. Push this repo to a private/public GitHub repository.
2. In **Render Dashboard → New → Web Service** (or Blueprint using `render.yaml`):
   * **Plan:** Free
   * **Build Command:** `npm install && npm run build`
   * **Start Command:** `npm start`
   * **Health Check Path:** `/health`
   * Add env vars: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `WHATSAPP_GROUP_JID`, `TIMEZONE=Asia/Kolkata`, `ADMIN_JIDS`, `ADMIN_SECRET`.
3. Open `https://your-render-app.onrender.com/qr?token=YOUR_ADMIN_SECRET` in a browser and scan the QR code via **WhatsApp → Linked Devices** (if you didn't already connect locally to the same Supabase DB).
4. In **UptimeRobot** (free), create an **HTTP(s) monitor** pointing to:
   * `https://your-render-app.onrender.com/health`
   * Interval: **5 minutes**
   This keeps the Render Free service awake 24/7 so `node-cron` and real-time poll vote tracking never sleep, and keeps Supabase Free Tier active.

---

## Scripts
* `npm run dev` — Run in watch mode with `tsx`
* `npm run typecheck` — TypeScript check (`tsc --noEmit`)
* `npm run build` — Compile to `dist/`
* `npm start` — Run compiled `dist/index.js`
* `npm test` — Run unit tests
