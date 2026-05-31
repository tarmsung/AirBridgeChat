// src/routes/mock.js
// Mock routes for EcoCash and Vending APIs to support full local development without external dependencies.

const express = require('express');
const crypto = require('crypto');
const axios = require('axios');

const router = express.Router();

// Active transactions in memory to support status polling
const transactions = new Map();

// 1. EcoCash OAuth Token Mock
router.post('/token', (req, res) => {
  console.info('[Mock EcoCash] Token requested');
  res.json({
    access_token: 'mock-ecocash-token-' + crypto.randomBytes(8).toString('hex'),
    expires_in: 3600
  });
});

// 2. EcoCash Initiate Payment Mock
router.post('/transactions/initiate', (req, res) => {
  const { merchantRef, amount, callbackUrl, merchantPhoneNumber } = req.body || {};
  console.info(`[Mock EcoCash] Initiate payment merchantRef=${merchantRef} amount=${amount} user=${merchantPhoneNumber}`);

  // Store transaction state
  transactions.set(merchantRef, {
    status: 'SUCCESS',
    amount: amount,
    ecocashRef: 'ECO-REF-' + Math.floor(Math.random() * 1000000)
  });

  // Asynchronously trigger the webhook callback after 3 seconds to simulate USSD pin entry
  setTimeout(async () => {
    const txn = transactions.get(merchantRef);
    if (!txn) return;

    const callbackPayload = {
      merchantRef,
      status: txn.status,
      amount: txn.amount,
      ecocashRef: txn.ecocashRef,
    };

    const rawBody = JSON.stringify(callbackPayload);
    const secret = process.env.ECOCASH_WEBHOOK_SECRET || 'supersecret';
    const signature = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

    try {
      console.info(`[Mock EcoCash] Sending callback to ${callbackUrl}`);
      await axios.post(callbackUrl, callbackPayload, {
        headers: {
          'x-ecocash-signature': `sha256=${signature}`,
          'Content-Type': 'application/json',
        },
        timeout: 5000,
      });
      console.info(`[Mock EcoCash] Callback delivered for merchantRef=${merchantRef}`);
    } catch (err) {
      console.error(`[Mock EcoCash] Callback delivery failed for ${merchantRef}:`, err.message);
    }
  }, 3000);

  res.json({
    status: 'PENDING',
    transactionId: 'ECO-TXN-' + Math.floor(Math.random() * 1000000)
  });
});

// 3. EcoCash Check Transaction Status Mock (for polling fallback)
router.get('/transactions/check', (req, res) => {
  const { merchantRef } = req.query || {};
  console.info(`[Mock EcoCash] Status check for merchantRef=${merchantRef}`);

  const txn = transactions.get(merchantRef);
  if (txn) {
    res.json({
      status: txn.status,
      amount: txn.amount,
      ecocashRef: txn.ecocashRef
    });
  } else {
    res.status(404).json({ error: 'Transaction not found' });
  }
});

// 4. Econet Recharge API Mock
router.post('/econet/recharge', (req, res) => {
  const { msisdn, amount } = req.body || {};
  console.info(`[Mock Econet] Recharging number=${msisdn} amount=$${amount}`);
  res.json({
    status: 'SUCCESS',
    transactionId: 'ECO-DISPATCH-' + Math.floor(Math.random() * 1000000),
    message: 'Top-up successful'
  });
});

// 5. NetOne Recharge API Mock
router.post('/netone/recharge', (req, res) => {
  const { msisdn, amount } = req.body || {};
  console.info(`[Mock NetOne] Recharging number=${msisdn} amount=$${amount}`);
  res.json({
    responseCode: '00',
    transactionRef: 'NET-DISPATCH-' + Math.floor(Math.random() * 1000000),
    description: 'Successful recharge'
  });
});

// 6. Telecel Recharge API Mock
router.post('/telecel/recharge', (req, res) => {
  // Telecel uses form-encoded, handled automatically by express urlencoded
  const { recipientMsisdn, amount } = req.body || {};
  console.info(`[Mock Telecel] Recharging number=${recipientMsisdn} amount=$${amount}`);
  res.json({
    success: true,
    referenceNumber: 'TCL-DISPATCH-' + Math.floor(Math.random() * 1000000),
    errorMessage: null
  });
});

module.exports = router;
