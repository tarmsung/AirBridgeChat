// src/services/ecocashPaymentService.js
// EcoCash Direct Merchant API — payment initiation and status polling.
//
// Design decisions:
//  - Payment initiation is fire-and-forget toward EcoCash; the result
//    arrives via the signed callback.  We store merchantRef in the session
//    BEFORE calling this function so it survives a process restart.
//  - Poll fallback (pollTransactionStatus) is called every 15s for up to
//    3 minutes in case the callback never fires (network issues, EcoCash
//    outage).  This is triggered from the webhook controller post-payment.
//  - On 401 responses we invalidate the cached token and retry once.

const axios = require('axios');
const { getAccessToken, invalidateToken } = require('./ecocashTokenManager');

const { ECOCASH_BASE_URL, ECOCASH_MERCHANT_CODE, ECOCASH_MERCHANT_PIN,
        ECOCASH_MERCHANT_NUMBER, ECOCASH_CALLBACK_URL } = process.env;

/**
 * Make an authenticated request to EcoCash, handling 401 token refresh.
 *
 * @param {string} method
 * @param {string} path
 * @param {Object} [data]
 * @param {Object} [params]
 * @returns {Promise<Object>} response.data
 */
async function ecocashRequest(method, path, data, params) {
  let token = await getAccessToken();

  const makeRequest = async (bearerToken) =>
    axios({
      method,
      url: `${ECOCASH_BASE_URL}${path}`,
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json',
      },
      data,
      params,
      timeout: 15_000,
    });

  try {
    const response = await makeRequest(token);
    return response.data;
  } catch (err) {
    if (err.response?.status === 401) {
      // Cached token was rejected — invalidate and retry once
      await invalidateToken();
      token = await getAccessToken();
      const response = await makeRequest(token);
      return response.data;
    }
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
  const body = {
    merchantCode:        ECOCASH_MERCHANT_CODE,
    merchantPin:         ECOCASH_MERCHANT_PIN,
    merchantNumber:      ECOCASH_MERCHANT_NUMBER,
    merchantRef,
    merchantPhoneNumber: customerPhone,
    description,
    // EcoCash requires exactly 2 decimal places as a string
    amount:              Number(amount).toFixed(2),
    currency:            'USD',
    callbackUrl:         ECOCASH_CALLBACK_URL,
  };

  console.info(`[EcoCash] Initiating payment merchantRef=${merchantRef} amount=${body.amount}`);
  return ecocashRequest('POST', '/transactions/initiate', body);
}

/**
 * Poll EcoCash for the current status of a transaction.
 * Used as a fallback when the callback never arrives.
 *
 * @param {string} merchantRef
 * @returns {Promise<Object>} EcoCash transaction status object
 */
async function checkTransactionStatus(merchantRef) {
  return ecocashRequest('GET', '/transactions/check', null, { merchantRef });
}

/**
 * Poll a pending transaction every 15 seconds for up to 3 minutes.
 * Resolves with the final EcoCash status object (SUCCESS/FAILED/PENDING).
 * Rejects if no conclusive status is received within the timeout.
 *
 * NOTE: This is only a fallback — primary flow is callback-driven.
 *
 * @param {string} merchantRef
 * @returns {Promise<Object>}
 */
async function pollTransactionStatus(merchantRef) {
  const INTERVAL_MS  = 15_000;
  const MAX_ATTEMPTS = 12; // 12 × 15s = 3 minutes

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await sleep(INTERVAL_MS);

    const data = await checkTransactionStatus(merchantRef);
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
