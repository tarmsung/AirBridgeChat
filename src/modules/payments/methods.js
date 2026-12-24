// src/modules/payments/methods.js
// The ways a customer can pay, and which gateway handles them.
//
//   PAYMENT_PROVIDER=ecocash   EcoCash Direct only (the original integration)
//   PAYMENT_PROVIDER=smilepay  ZB Smile & Pay: every method below
//
// kind decides what happens after the customer taps Pay:
//   PUSH  a PIN prompt goes to the wallet's phone (needs that number)
//   CODE  the customer enters a payment code in their wallet app
//   LINK  the customer finishes on the gateway's own payment page

const METHODS = [
  { id: 'ECOCASH',   title: 'EcoCash',           kind: 'PUSH', network: 'ECONET' },
  { id: 'ONEMONEY',  title: 'OneMoney',          kind: 'PUSH', network: 'NETONE' },
  { id: 'INNBUCKS',  title: 'InnBucks',          kind: 'CODE' },
  { id: 'OMARI',     title: "O'mari",            kind: 'LINK' },
  { id: 'SMILECASH', title: 'SmileCash',         kind: 'LINK' },
  { id: 'CARD',      title: 'Visa / Mastercard', kind: 'LINK' },
];

const provider = () => (process.env.PAYMENT_PROVIDER || 'ecocash').toLowerCase();

/** Methods customers can pick right now, alphabetical. */
function enabledMethods() {
  const list = provider() === 'smilepay' ? METHODS : METHODS.filter((m) => m.id === 'ECOCASH');
  return [...list].sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }));
}

function getMethod(id) {
  return enabledMethods().find((m) => m.id === String(id || '').toUpperCase()) || null;
}

const NETWORK_TITLE = { ECONET: 'Econet', NETONE: 'NetOne' };

module.exports = { METHODS, enabledMethods, getMethod, provider, NETWORK_TITLE };
