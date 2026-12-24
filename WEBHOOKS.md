# AirBridge webhooks

The addresses other services call on AirBridge, and what to enter in each
dashboard. All three go to the **api** process (`src/app/api.js`).

`<host>` is the public HTTPS address of the api:

| Where | `<host>` |
|---|---|
| Local test (ngrok, changes every time ngrok restarts) | `https://nastiness-dander-trapezoid.ngrok-free.dev` |
| Production | your server's domain, e.g. `https://api.airbridge.info` |

Secrets are never written here; they live in `.env` (git-ignored).

| # | Who calls | Address | Status |
|---|---|---|---|
| 1 | Meta — WhatsApp messages | `<host>/webhook/whatsapp` | Set up now |
| 2 | Meta — WhatsApp Flow (order form) | `<host>/whatsapp/flows` | Later, when the Flow is created |
| 3 | EcoCash — payment result | `<host>/webhook/ecocash` | When EcoCash credentials arrive |

Rechargely sends no webhooks: the answer to each payment comes back on the request itself.

---

## 1. WhatsApp messages (Meta)

**Where:** developers.facebook.com → AirBridge app → WhatsApp → Configuration → Webhook → Edit

| Field | Value |
|---|---|
| Callback URL | `<host>/webhook/whatsapp` |
| Verify token | the value of `WHATSAPP_VERIFY_TOKEN` in `.env` |

Click **Verify and save**. Then under **Webhook fields**, subscribe to:

| Field | Why |
|---|---|
| `messages` | Customer messages, button/list replies, finished Flows. **Required.** |

Nothing else is needed. Delivery receipts also arrive under `messages` and are ignored.

**How AirBridge checks it**
- Verify step: Meta sends `GET ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`; AirBridge echoes the challenge if the token matches `WHATSAPP_VERIFY_TOKEN`.
- Every message: Meta signs the body with the App secret in `X-Hub-Signature-256`; AirBridge rejects anything not signed with `WHATSAPP_APP_SECRET` (HTTP 401).
- Duplicates (Meta re-sends) are dropped by message id.

**If "Verify and save" works but messages don't arrive:** the app may not be subscribed to the WhatsApp Business Account. Check with
`GET https://graph.facebook.com/v23.0/<WABA_ID>/subscribed_apps`; subscribe with `POST` to the same address (token in the `Authorization` header).

**Check it yourself** (should print `hello`):

```powershell
curl.exe "<host>/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=<WHATSAPP_VERIFY_TOKEN>&hub.challenge=hello"
```

---

## 2. WhatsApp Flow data endpoint (Meta) — later

Only needed once the order form Flow (`flow/airbridge_order_flow.json`) is created.

**Where:** WhatsApp Manager → Flows → the AirBridge order Flow → Endpoint

| Field | Value |
|---|---|
| Endpoint URI | `<host>/whatsapp/flows` |
| Public key | upload once per phone number (see README → WhatsApp Flow) |

**How AirBridge checks it:** `X-Hub-Signature-256` with `WHATSAPP_APP_SECRET`; bodies are encrypted with the key pair (`FLOW_PRIVATE_KEY` in `.env`). Replies: 432 bad signature, 421 can't decrypt (Meta then refetches the public key).

Then set `WA_ORDER_FLOW_ID` in `.env`.

---

## 3. EcoCash payment callback

**Where:** given to EcoCash when the merchant account is set up (developer portal or by email), and set in `.env` as `ECOCASH_CALLBACK_URL`.

| Field | Value |
|---|---|
| Callback URL | `<host>/webhook/ecocash` |
| Method | `POST`, JSON |
| Signature header | `X-EcoCash-Signature: sha256=<hex HMAC-SHA256 of the raw body>` |
| Signing secret | shared with EcoCash; `ECOCASH_WEBHOOK_SECRET` in `.env` |

**How AirBridge checks it:** a wrong signature is ignored; a missing one is tolerated (the sandbox sends none). Either way the callback is only a hint: AirBridge asks EcoCash's status lookup what happened before marking anything paid. If a callback is lost, the scheduler polls EcoCash after 90 seconds.

Fields read from the body (any of): `clientReference` / `sourceReference` (= AirBridge's order id), `transactionOperationStatus` / `status`.
