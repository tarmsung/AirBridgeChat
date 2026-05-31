# AirBridge 🌉

> Production-ready WhatsApp airtime chatbot for Zimbabwe — EcoCash payments to any Zim mobile network.

AirBridge lets EcoCash users buy airtime for **Econet**, **NetOne**, or **Telecel** numbers by chatting on WhatsApp. Payment is collected via EcoCash's Direct Merchant API (USSD push), and airtime is dispatched automatically from pre-purchased float.

---

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [Prerequisites](#prerequisites)
- [Setup](#setup)
- [Running Locally](#running-locally)
- [Configuration Reference](#configuration-reference)
- [Conversation Flow](#conversation-flow)
- [Admin API](#admin-api)
- [Production Checklist](#production-checklist)
- [File Structure](#file-structure)

---

## Architecture Overview

```
WhatsApp User
     │  (WhatsApp Cloud API)
     ▼
┌─────────────────┐
│  Express Server  │  POST /webhook/whatsapp
│                  │  GET  /webhook/whatsapp  (verification)
│                  │  POST /webhook/ecocash   (payment callback)
│                  │  GET  /admin/*           (admin API)
└────────┬─────────┘
         │
         ├── Bot Router & Step Handlers ──► Redis (session store)
         │
         ├── EcoCash Payment Service ──────► EcoCash API (USSD push)
         │
         └── BullMQ Queue ──────────────────► Redis (job queue)
                  │
                  ▼
         ┌────────────────┐
         │ Dispatch Worker │ ──► Network Recharge API
         │                │ ──► PostgreSQL (transactions, float)
         └────────────────┘
```

### Key Design Decisions

| Decision | Rationale |
|---|---|
| **BullMQ queue for dispatch** | Airtime dispatch is never done inline. Queue gives retries, backoff, and separation of concerns. |
| **Redis session hashes** | O(1) reads per message, sliding TTL, and atomic HINCRBY for retry counter. |
| **FOR UPDATE row lock in debit_float()** | Prevents double-spend when multiple workers process jobs concurrently. |
| **merchantRef stored pre-payment** | If the process crashes after initiating payment but before the callback, the ref can be recovered from the session. |
| **Immediate 200 on webhooks** | Both Meta and EcoCash retry if they don't get 200 within their timeout. Processing happens asynchronously after ACK. |
| **HMAC-SHA256 on EcoCash callbacks** | Prevents fraudulent payment notifications from triggering airtime dispatch. |

---

## Prerequisites

- Node.js >= 18.0.0
- PostgreSQL >= 14
- Redis >= 6
- A Meta Developer account with a WhatsApp Business App configured
- EcoCash Direct Merchant API credentials
- A publicly reachable HTTPS URL (ngrok works for local dev)

---

## Setup

### 1. Clone and install dependencies

```bash
git clone <repo-url>
cd airbridge
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
# Edit .env with your actual credentials
```

### 3. Create the database

```bash
createdb airbridge
npm run migrate
# or manually: psql $DATABASE_URL -f src/db/migrations/001_initial.sql
```

### 4. Seed initial float balances (optional)

The migration already inserts float accounts with $0.00 balance.
Top them up via the admin API before going live:

```bash
curl -X POST http://localhost:3000/admin/float/topup \
  -H "X-Admin-Key: your_admin_key" \
  -H "Content-Type: application/json" \
  -d '{"network":"ECONET","amount":100,"reference":"initial-topup-001"}'
```

### 5. Configure WhatsApp webhook

1. Go to Meta Developer Console → Your App → WhatsApp → Configuration
2. Set webhook URL to: `https://your-domain.com/webhook/whatsapp`
3. Set verify token to match `WHATSAPP_VERIFY_TOKEN` in your `.env`
4. Subscribe to the `messages` webhook field

---

## Running Locally

```bash
# Development (auto-restart on change)
npm run dev

# Production
npm start

# Run dispatch worker in a separate process (optional)
npm run worker
```

> **Tip:** Use [ngrok](https://ngrok.com) to expose your local server for webhook testing:
> ```bash
> ngrok http 3000
> ```
> Then set `ECOCASH_CALLBACK_URL` and update the Meta webhook URL to your ngrok URL.

---

## Configuration Reference

| Variable | Description |
|---|---|
| `PORT` | HTTP server port (default: 3000) |
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis connection string |
| `WHATSAPP_TOKEN` | Meta Graph API Bearer token |
| `WHATSAPP_PHONE_NUMBER_ID` | WhatsApp Business phone number ID |
| `WHATSAPP_VERIFY_TOKEN` | Your chosen token for webhook verification |
| `OPS_WHATSAPP_NUMBER` | Ops WhatsApp number for alerts (2637XXXXXXXX) |
| `ECOCASH_BASE_URL` | EcoCash API base URL |
| `ECOCASH_CLIENT_ID` | OAuth2 client ID |
| `ECOCASH_CLIENT_SECRET` | OAuth2 client secret |
| `ECOCASH_MERCHANT_CODE` | Your EcoCash merchant code |
| `ECOCASH_MERCHANT_PIN` | Your EcoCash merchant PIN |
| `ECOCASH_MERCHANT_NUMBER` | Your EcoCash merchant phone number |
| `ECOCASH_CALLBACK_URL` | Public HTTPS URL for payment callbacks |
| `ECOCASH_WEBHOOK_SECRET` | Shared secret for HMAC-SHA256 callback verification |
| `ADMIN_API_KEY` | Secret key for admin routes (X-Admin-Key header) |
| `OPS_EMAIL` | Email address for ops alerts |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | SMTP server credentials |

---

## Conversation Flow

```
User says "hi"
        │
        ▼
    GREETING ──────────────────────────────────────────────────────────────────┐
        │ "Welcome! Enter recipient number:"                                    │
        ▼                                                                      │
COLLECT_RECIPIENT                                                               │
        │ Validates Zimbabwe number, detects network                           │
        │ Checks float availability (silently blocks if critical)              │
        ▼                                                                      │
 CONFIRM_NETWORK                                                                │
        │ Shows number + network, asks yes/no                                  │
        ▼                                                                      │
  COLLECT_AMOUNT                                                                │
        │ Validates $0.50–$50.00 USD                                           │
        │ Calculates platform fee (ECONET=$0.00, others=$0.10)                 │
        ▼                                                                      │
  CONFIRM_ORDER                                                                 │
        │ Shows order summary with fee breakdown                               │
        │ On "confirm":                                                        │
        │   1. Generates merchantRef                                           │
        │   2. Inserts PENDING transaction in DB                               │
        │   3. Initiates EcoCash USSD push                                    │
        ▼                                                                      │
 AWAITING_PAYMENT                                                               │
        │ (EcoCash callback or poll fallback)                                  │
        │                                                                      │
        ├── PAID ──► BullMQ job enqueued ──► airtime dispatched               │
        │                    │                                                 │
        │                    └─ "✅ Airtime Sent!" WhatsApp message            │
        │                                                                      │
        └── FAILED ──► Customer notified ──► Ops alerted                      │
                                                                               │
At any step: "cancel"/"0"/"menu"/"stop" ──────────────────────────────────────┘
```

**Retry policy:** 3 invalid inputs per step → session destroyed, user prompted to restart.

---

## Admin API

All admin routes require the `X-Admin-Key` header.

### `POST /admin/float/topup`
Credit a float account after purchasing pre-paid airtime from a network.

```json
{
  "network": "ECONET",
  "amount": 50.00,
  "reference": "topup-invoice-2024-001"
}
```

### `GET /admin/float/balances`
Returns current balance, low water mark, and zone (HEALTHY/WARNING/CRITICAL) for all networks.

### `GET /admin/transactions?limit=20&offset=0&status=FAILED`
Paginated transaction list. Optional `status` filter.

### `GET /admin/dashboard`
Aggregate stats (pending/paid/dispatched/failed counts) + float summary.

### `GET /health`
Health check endpoint (no auth required).

---

## Float Zones & Alerts

| Zone | Condition | Action |
|---|---|---|
| HEALTHY | balance > $30 | Clear block flag |
| WARNING | $5 < balance ≤ $30 | Alert ops (15-min cooldown) |
| CRITICAL | balance ≤ $5 | Alert ops (5-min cooldown) + block new orders |

Zones are checked:
- After every successful airtime dispatch (debit)
- Every 5 minutes via cron
- After every float topup (via admin API)

---

## Fee Structure

| Destination Network | Platform Fee | Example: $2 airtime |
|---|---|---|
| Econet | $0.00 | Total: $2.00 |
| NetOne | $0.10 | Total: $2.10 |
| Telecel | $0.10 | Total: $2.10 |

The fee is shown as a separate line item in the order summary.

---

## Production Checklist

- [ ] Set all environment variables in your deployment platform
- [ ] Run the database migration
- [ ] Seed float accounts with initial balance via admin API
- [ ] Configure WhatsApp webhook URL in Meta Developer Console
- [ ] Register EcoCash callback URL with EcoCash merchant support
- [ ] Configure `ECOCASH_WEBHOOK_SECRET` to match what EcoCash sends
- [ ] Replace stub dispatch functions in `src/services/airtimeDispatch.js` with real API calls
- [ ] Set up process manager (PM2, systemd, or Docker) for auto-restart
- [ ] Set up log aggregation (Papertrail, Datadog, etc.)
- [ ] Configure SSL/TLS termination (required for WhatsApp and EcoCash webhooks)
- [ ] Set up database backups
- [ ] Monitor Redis memory usage (sessions auto-expire but keys can accumulate)

---

## File Structure

```
airbridge/
├── src/
│   ├── bot/
│   │   ├── messageRouter.js       # Routes messages by session step
│   │   └── stepHandlers.js        # One handler per conversation state
│   ├── services/
│   │   ├── redisClient.js         # Singleton ioredis client
│   │   ├── sessionManager.js      # Redis session CRUD with sliding TTL
│   │   ├── floatManager.js        # Float debit/credit/zone evaluation
│   │   ├── alertService.js        # WhatsApp + email ops alerts
│   │   ├── ecocashTokenManager.js # OAuth2 token fetch + Redis cache
│   │   ├── ecocashPaymentService.js # Initiate payment + poll fallback
│   │   └── airtimeDispatch.js     # Route to correct network API ⚠️ replace stubs
│   ├── workers/
│   │   └── dispatchWorker.js      # BullMQ worker: dispatch + retry
│   ├── controllers/
│   │   ├── webhookController.js   # EcoCash callback handler
│   │   └── whatsappController.js  # WhatsApp webhook handler
│   ├── routes/
│   │   ├── webhook.js             # POST /webhook/ecocash
│   │   ├── whatsapp.js            # POST/GET /webhook/whatsapp
│   │   └── admin.js               # Admin routes
│   ├── db/
│   │   ├── index.js               # PostgreSQL pool
│   │   └── migrations/
│   │       └── 001_initial.sql    # Full schema
│   ├── cron/
│   │   └── floatMonitor.js        # node-cron schedules
│   ├── utils/
│   │   ├── phoneUtils.js          # Zimbabwe number normalisation
│   │   └── idempotency.js         # merchantRef generation
│   └── index.js                   # App entry point
├── .env.example
├── package.json
└── README.md
```

> ⚠️ **`src/services/airtimeDispatch.js`** contains stub implementations for the network recharge APIs. You must replace these with real HTTP calls to Econet, NetOne, and Telecel's respective APIs before going live.
