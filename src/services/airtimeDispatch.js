// src/services/airtimeDispatch.js
// Route airtime recharge requests to the correct Zimbabwean network API.
//
// Each network exposes its own vending/recharge REST API with distinct
// authentication schemes and response formats. All three handlers follow
// the same contract:
//
//  Input:  recipientNumber (2637XXXXXXXX), amount (USD number)
//  Output: networkRef string on success
//  Throws: Error with a descriptive message on failure
//
// Errors thrown here bubble up to dispatchWorker, which handles retries
// via BullMQ exponential backoff and float refunds on final failure.
//
// ─── Auth schemes ──────────────────────────────────────────────────────────
//  ECONET  — API-Key header + merchant credentials in JSON body
//  NETONE  — HTTP Basic auth (username:password) + JSON body
//  TELECEL — Bearer token (static key) + form-encoded body
//
// All timeouts are 20 s — enough for slow downstream APIs but short enough
// to fail before BullMQ's lock duration (30 s default).

const axios = require('axios');

// ─── Shared helpers ───────────────────────────────────────────────────────────

/**
 * Classify an axios error as retriable or terminal.
 *  - Network/timeout errors  → retriable (BullMQ will retry)
 *  - 4xx client errors       → terminal (bad request, wrong credentials)
 *  - 5xx server errors       → retriable
 */
function classifyError(err, network) {
  if (!err.response) {
    // Network error or timeout — definitely retriable
    throw new Error(`[${network}] Network error: ${err.message}`);
  }

  const { status, data } = err.response;

  if (status >= 400 && status < 500) {
    // Client error — retrying won't help; surface the API message
    const detail = data?.message || data?.error || JSON.stringify(data);
    const terminal = new Error(`[${network}] Client error ${status}: ${detail}`);
    terminal.terminal = true; // Signal to caller that retries are pointless
    throw terminal;
  }

  // 5xx — throw so BullMQ retries
  throw new Error(`[${network}] Server error ${status}: ${err.message}`);
}

// ─── ECONET ───────────────────────────────────────────────────────────────────
// API style: REST/JSON with API-Key header.
// Expected success response:
//   { status: "SUCCESS", transactionId: "ECO-XXXXXXXXXX", ... }

async function dispatchEconet(recipientNumber, amount) {
  const {
    ECONET_RECHARGE_URL,
    ECONET_API_KEY,
    ECONET_MERCHANT_ID,
    ECONET_MERCHANT_PIN,
  } = process.env;

  let response;
  try {
    response = await axios.post(
      ECONET_RECHARGE_URL,
      {
        merchantId:  ECONET_MERCHANT_ID,
        merchantPin: ECONET_MERCHANT_PIN,
        msisdn:      recipientNumber,      // 2637XXXXXXXX format
        amount:      Number(amount).toFixed(2),
        currency:    'USD',
        type:        'AIRTIME',
      },
      {
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key':    ECONET_API_KEY,
        },
        timeout: 20_000,
      }
    );
  } catch (err) {
    classifyError(err, 'ECONET');
  }

  const { status, transactionId, message } = response.data || {};

  if (status !== 'SUCCESS' || !transactionId) {
    throw new Error(`[ECONET] Unexpected response — status="${status}" message="${message}"`);
  }

  console.info(`[Dispatch] ECONET success — ref=${transactionId}`);
  return transactionId;
}

// ─── NETONE ───────────────────────────────────────────────────────────────────
// API style: REST/JSON with HTTP Basic auth.
// Expected success response:
//   { responseCode: "00", transactionRef: "NET-XXXXXXXXXX", description: "..." }
//   responseCode "00" = success (common telco convention).

async function dispatchNetone(recipientNumber, amount) {
  const {
    NETONE_RECHARGE_URL,
    NETONE_USERNAME,
    NETONE_PASSWORD,
    NETONE_DEALER_CODE,
  } = process.env;

  // HTTP Basic auth: base64(username:password)
  const basicCreds = Buffer.from(`${NETONE_USERNAME}:${NETONE_PASSWORD}`).toString('base64');

  let response;
  try {
    response = await axios.post(
      NETONE_RECHARGE_URL,
      {
        dealerCode:  NETONE_DEALER_CODE,
        msisdn:      recipientNumber,
        amount:      Number(amount).toFixed(2),
        currency:    'USD',
        productType: 'AIRTIME',
      },
      {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Basic ${basicCreds}`,
        },
        timeout: 20_000,
      }
    );
  } catch (err) {
    classifyError(err, 'NETONE');
  }

  const { responseCode, transactionRef, description } = response.data || {};

  // "00" is the standard success code in telco APIs
  if (responseCode !== '00' || !transactionRef) {
    throw new Error(
      `[NETONE] Recharge failed — code="${responseCode}" description="${description}"`
    );
  }

  console.info(`[Dispatch] NETONE success — ref=${transactionRef}`);
  return transactionRef;
}

// ─── TELECEL ──────────────────────────────────────────────────────────────────
// API style: REST with form-encoded body and static Bearer token.
// Expected success response:
//   { success: true, referenceNumber: "TCL-XXXXXXXXXX", ... }

async function dispatchTelecel(recipientNumber, amount) {
  const {
    TELECEL_RECHARGE_URL,
    TELECEL_API_TOKEN,
    TELECEL_PARTNER_CODE,
  } = process.env;

  // URLSearchParams produces the application/x-www-form-urlencoded body
  const body = new URLSearchParams({
    partnerCode:     TELECEL_PARTNER_CODE,
    recipientMsisdn: recipientNumber,
    amount:          Number(amount).toFixed(2),
    currency:        'USD',
    serviceType:     'AIRTIME',
  });

  let response;
  try {
    response = await axios.post(TELECEL_RECHARGE_URL, body.toString(), {
      headers: {
        'Content-Type':  'application/x-www-form-urlencoded',
        'Authorization': `Bearer ${TELECEL_API_TOKEN}`,
      },
      timeout: 20_000,
    });
  } catch (err) {
    classifyError(err, 'TELECEL');
  }

  const { success, referenceNumber, errorMessage } = response.data || {};

  if (!success || !referenceNumber) {
    throw new Error(
      `[TELECEL] Recharge failed — success=${success} error="${errorMessage}"`
    );
  }

  console.info(`[Dispatch] TELECEL success — ref=${referenceNumber}`);
  return referenceNumber;
}

// ─── Public router ────────────────────────────────────────────────────────────

/**
 * Route an airtime dispatch to the correct network handler.
 *
 * @param {string} network          - 'ECONET' | 'NETONE' | 'TELECEL'
 * @param {string} recipientNumber  - Normalised 2637XXXXXXXX
 * @param {number} amount           - USD amount to recharge
 * @returns {Promise<string>}       - Network reference string (stored in transactions.network_ref)
 * @throws {Error}                  - Bubbles up to BullMQ worker for retry handling
 */
async function dispatchAirtime(network, recipientNumber, amount) {
  console.info(`[Dispatch] → ${network} ${recipientNumber} $${Number(amount).toFixed(2)}`);

  switch (network) {
    case 'ECONET':  return dispatchEconet(recipientNumber, amount);
    case 'NETONE':  return dispatchNetone(recipientNumber, amount);
    case 'TELECEL': return dispatchTelecel(recipientNumber, amount);
    default:
      throw new Error(`Unknown network: ${network}`);
  }
}

module.exports = { dispatchAirtime };
