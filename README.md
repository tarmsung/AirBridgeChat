# AirBridge 🌉

WhatsApp shop for Zimbabwe: customers buy airtime, data bundles, ZESA tokens and
bill payments from Rechargely's catalogue, pay with EcoCash, and get their
receipt (and token) in the chat. Orders are fulfilled from AirBridge's
Rechargely USD wallet.

See [PROJECT_STATE.md](PROJECT_STATE.md) for the full picture, open questions and to-dos.

## Architecture

Three processes, one Postgres, one Redis:

| Process | Start | Does | If it's down |
|---|---|---|---|
| `src/app/api.js` | `npm start` | WhatsApp webhook, Flow endpoint, EcoCash callback, admin API | Meta/EcoCash retry |
| `src/app/worker.js` | `npm run start:worker` | Fulfils PAID orders through Rechargely (BullMQ `fulfil`) | Jobs wait in Redis |
| `src/app/scheduler.js` | `npm run start:scheduler` | EcoCash poll + expiry, stale-order check, wallet check, catalogue sync, daily summary. **Run one copy.** | Alerts/clean-up run late |

```
Customer ─WhatsApp─► api ─► chat (Flow or list menu) ─► pre-auth (Rechargely) ─► EcoCash USSD push
EcoCash callback/poll ─► PAID ─► fulfil queue ─► worker: FULFILLING ─► auth (once) ─► receipt
```

## Code layout

```
src/
  app/        api.js · worker.js · scheduler.js · scheduledJobs.js
  modules/
    chat/              router (entry), menu (text/list fallback), ordering (shared rules), session
    flows/             WhatsApp Flow endpoint, screens, encryption, sessions, send
    catalogue/         Rechargely product sync, fees, limits; reference validation
    messaging/         Cloud API client + webhook
    orders/            order rows, status transitions + audit log
    payments-ecocash/  EcoCash API, callback, reconcilePayment
    fulfilment/        Rechargely client, fulfil queue + worker, review
    receipts/  customers/  wallet/  refunds/  alerts/  admin/
  shared/     config, db, redis, phone, ids
  db/         migrate.js + migrations/*.sql
flow/         airbridge_order_flow.json (upload to Meta)
test/         unit tests; test/integration = end-to-end with fake Rechargely/EcoCash/WhatsApp
```

## Setup

Node 18+, PostgreSQL 14+, Redis 5+ (6.2+ recommended for BullMQ).

```bash
npm install
cp .env.example .env      # fill in
npm run migrate           # applies src/db/migrations in order; safe to re-run
```

Then start the three processes (`npm run dev`, `npm run dev:worker`, `npm run dev:scheduler` while developing).

**Catalogue:** the scheduler syncs Rechargely's products hourly. New products arrive
**switched off**; enable what you sell:

```bash
curl -X POST localhost:3000/admin/catalogue/sync -H "X-Admin-Key: $ADMIN_API_KEY"
curl -X PATCH localhost:3000/admin/catalogue/products/9 -H "X-Admin-Key: $ADMIN_API_KEY" \
     -H "Content-Type: application/json" -d '{"enabled": true}'
```

**Wallet:** record each Rechargely Fund Account top-up so the ledger matches:
`POST /admin/wallet/topup {"amount": 100, "reference": "<fund ref>"}`.

### WhatsApp Cloud API

1. Meta app with WhatsApp; webhook URL `https://<host>/webhook/whatsapp`, verify token = `WHATSAPP_VERIFY_TOKEN`; subscribe to `messages`.
2. Fill in `WHATSAPP_*` in `.env`.

### WhatsApp Flow (order form)

1. Create a key pair (keep `private.pem` out of git — `*.pem` is ignored):
   ```bash
   openssl genrsa -des3 -out private.pem 2048
   openssl rsa -in private.pem -outform PEM -pubout -out public.pem
   ```
2. Upload the public key: `POST https://graph.facebook.com/v23.0/{PHONE_NUMBER_ID}/whatsapp_business_encryption` with form field `business_public_key`.
3. Create the Flow in WhatsApp Manager from `flow/airbridge_order_flow.json`, endpoint `https://<host>/whatsapp/flows`.
4. Set `WA_ORDER_FLOW_ID`, `FLOW_PRIVATE_KEY` (one line, `\n` for newlines), `FLOW_PRIVATE_KEY_PASSPHRASE`. Keep `WA_FLOW_MODE=draft` until the Flow is published.

With `WA_ORDER_FLOW_ID` empty the bot uses the text/list menu only. Customers can always type **menu** for it.

## Chat commands

`hi` — order (Flow, or menu) · `menu` — text/list menu · `token` — resend last ZESA token · `cancel` — start over

## Order statuses

`PENDING` → `PAID` → `FULFILLING` → `DISPATCHED`
Other ends: `EXPIRED`, `FAILED` (payment), `PROCESSING` (Rechargely 202), `NEEDS_REVIEW` (auth outcome unknown),
`REFUND_DUE` → `REFUNDED`.

Auth is sent **once**. `FULFILLING` is saved before it; anything unclear goes to `NEEDS_REVIEW` for a person to check in the Rechargely Transactions report — never retried automatically.

## Admin API (`X-Admin-Key` header)

| | |
|---|---|
| `GET /admin/dashboard` | wallet, orders by status, last 24h |
| `GET /admin/orders?status=A,B` · `GET /admin/orders/:ref` | orders; one order with every Rechargely attempt |
| `GET /admin/review` · `POST /admin/orders/:ref/resolve` | `{outcome: DISPATCHED\|REFUND_DUE, note, fulfilmentRef?, token?}` |
| `GET /admin/refunds` · `POST /admin/orders/:ref/refunded` | `{refundRef, note?}` |
| `GET /admin/wallet` · `POST /admin/wallet/topup` · `/adjust` · `/low-water-mark` | wallet ledger |
| `GET /admin/catalogue` · `POST /admin/catalogue/sync` | products |
| `PATCH /admin/catalogue/products/:id` | `enabled, fee_fixed, fee_percent, max_amount_override, sort_order` |
| `PATCH /admin/catalogue/categories/:cat` | `display_name, fee_fixed, fee_percent, max_amount, sort_order` |

## Tests

```bash
npm test                    # unit tests
npm run test:integration    # end to end: needs Postgres + Redis 5+
```

The integration suite creates its own `airbridge_test` database (dropped and re-created each run) and uses
Redis db 15 at `TEST_REDIS_URL` (default `redis://localhost:6380/15`). It runs every Rechargely test
outcome (`…0000` invalid, `…0091` down, `…0005` refunded, `…0009` processing, a timeout) plus the Flow,
the text menu, expiry, a worker crash and the wallet running dry.
