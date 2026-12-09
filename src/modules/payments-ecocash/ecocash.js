// src/modules/payments-ecocash/ecocash.js
// EcoCash Direct Merchant API: payment initiation (USSD push) and status lookup.
// Auth: X-API-KEY header. Sandbox vs live is chosen from ECOCASH_BASE_URL.
// The poll fallback for lost callbacks runs in the scheduler (app/scheduler.js).

const axios = require('axios');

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
  const url = `${process.env.ECOCASH_BASE_URL}${path}`;
  console.info(`[EcoCash] ${method} ${url}`, data ? JSON.stringify(data) : '');
  try {
    const response = await axios({
      method,
      url,
      headers: {
        'X-API-KEY':    process.env.ECOCASH_API_KEY,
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
  const isSandbox = (process.env.ECOCASH_BASE_URL || '').includes('developers.ecocash.co.zw');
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
  const isSandbox = (process.env.ECOCASH_BASE_URL || '').includes('developers.ecocash.co.zw');
  const path = isSandbox
    ? '/api/v1/transaction/c2b/status/sandbox'
    : '/api/v1/transaction/c2b/status/live';

  return ecocashRequest('POST', path, {
    sourceMobileNumber: customerPhone,
    sourceReference:    merchantRef,
  });
}

module.exports = { initiatePayment, checkTransactionStatus };
