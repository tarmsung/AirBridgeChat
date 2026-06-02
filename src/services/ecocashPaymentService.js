// src/services/ecocashPaymentService.js
// EcoCash Direct Merchant API — payment initiation and status polling.
//
// Auth: X-API-KEY header (static key, no OAuth2).
// Design decisions:
//  - Payment initiation is fire-and-forget toward EcoCash; the result
//    arrives via the signed callback.  We store merchantRef in the session
//    BEFORE calling this function so it survives a process restart.
//  - Poll fallback (pollTransactionStatus) is called every 15s for up to
//    3 minutes in case the callback never fires (network issues, EcoCash
//    outage).  This is triggered from the webhook controller post-payment.

const axios = require('axios');

const { ECOCASH_BASE_URL, ECOCASH_API_KEY } = process.env;

/**
 * Make an authenticated request to EcoCash using X-API-KEY header.
 *
 * @param {string} method
 * @param {string} path
 * @param {Object} [data]
 * @param {Object} [params]
 * @returns {Promise<Object>} response.data
 */
async function ecocashRequest(method, path, data, params) {
  const url = `${ECOCASH_BASE_URL}${path}`;
  console.info(`[EcoCash] ${method} ${url}`, data ? JSON.stringify(data) : '');
  try {
    const response = await axios({
      method,
      url,
      headers: {
        'X-API-KEY':    ECOCASH_API_KEY,
        'Content-Type': 'application/json',
      },
      data,
      params,
      timeout: 15_000,
    });
    console.info(`[EcoCash] Response ${response.status}:`, JSON.stringify(response.data));
    return response.data;
  } catch (err) {
    const status = err.response?.status;
    const body   = JSON.stringify(err.response?.data);
    console.error(`[EcoCash] Request failed — HTTP ${status}: ${body} | ${err.message}`);
    throw err;
  }
}

/**
 * Initiate a USSD push payment request to EcoCash.
 * The customer will receive a USSD prompt on their phone to approve.
 *
 * @param {Object} params
 * @param {string} params.merchantRef      - Our unique idempotency key
 * @param {string} params.customerPhone    - Payer's number (2637XXXXXXXX)
 * @param {number} params.amount           - USD amount (e.g. 1.10)
 * @param {string} params.description      - Short description shown to customer
 * @returns {Promise<Object>}              - EcoCash API response body
 */
async function initiatePayment({ merchantRef, customerPhone, amount, description }) {
  const isSandbox = (ECOCASH_BASE_URL || '').includes('developers.ecocash.co.zw');
  const path = isSandbox
    ? '/api/v2/payment/instant/c2b/sandbox'
    : '/api/v2/payment/instant/c2b/live';

  const body = {
    customerMsisdn:  customerPhone,
    amount:          Number(amount),
    reason:          description,
    currency:        'USD',
    sourceReference: merchantRef,   // UUID — used for lookup and idempotency
  };

  console.info(`[EcoCash] Initiating payment ref=${merchantRef} amount=${body.amount}`);
  return ecocashRequest('POST', path, body);
}

/**
 * Look up the current status of a transaction via EcoCash Transaction Lookup API.
 * Used as a fallback when the callback never arrives.
 *
 * @param {string} merchantRef    - UUID sent as sourceReference to EcoCash
 * @param {string} customerPhone  - Customer's mobile number (2637XXXXXXXX)
 * @returns {Promise<Object>}     - EcoCash transaction status object
 */
async function checkTransactionStatus(merchantRef, customerPhone) {
  const isSandbox = (ECOCASH_BASE_URL || '').includes('developers.ecocash.co.zw');
  const path = isSandbox
    ? '/api/v1/transaction/c2b/status/sandbox'
    : '/api/v1/transaction/c2b/status/live';

  return ecocashRequest('POST', path, {
    sourceMobileNumber: customerPhone,
    sourceReference:    merchantRef,
  });
}

/**
 * Poll a pending transaction every 15 seconds for up to 3 minutes.
 * Resolves with the final EcoCash status object (SUCCESS/FAILED/PENDING).
 * Rejects if no conclusive status is received within the timeout.
 *
 * NOTE: This is only a fallback — primary flow is callback-driven.
 *
 * @param {string} merchantRef
 * @param {string} customerPhone - Required by EcoCash Transaction Lookup API
 * @returns {Promise<Object>}
 */
async function pollTransactionStatus(merchantRef, customerPhone) {
  const INTERVAL_MS  = 15_000;
  const MAX_ATTEMPTS = 12; // 12 × 15s = 3 minutes

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await sleep(INTERVAL_MS);

    const data = await checkTransactionStatus(merchantRef, customerPhone);
    // Real API returns { status, amount: { amount, currency }, ecocashReference, ... }
    const status = (data.status || '').toUpperCase();

    console.info(`[EcoCash] Poll #${attempt} merchantRef=${merchantRef} status=${status}`);

    if (status === 'SUCCESS' || status === 'PAID') {
      return data;
    }

    if (status === 'FAILED' || status === 'CANCELLED') {
      throw new Error(`EcoCash payment ${status.toLowerCase()} for ${merchantRef}`);
    }
    // PENDING — keep polling
  }

  throw new Error(`EcoCash poll timeout exceeded for ${merchantRef}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { initiatePayment, checkTransactionStatus, pollTransactionStatus };
