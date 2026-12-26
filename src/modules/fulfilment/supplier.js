// src/modules/fulfilment/supplier.js
// Which supplier delivers orders: SUPPLIER=rechargely (default) or xash.
//
// Every supplier module has the same shape:
//   name, title, preAuthTtlSeconds(), isTestKey()
//   preAuth(req)      check the details and price; no money moves
//   auth(req)         buy, once
//   getProducts()     raw catalogue
//   check(req)        (Xash only) what happened to a sale; safe to call any time
//   getBalance()      (Xash only) the real balance
// An order keeps the supplier it was created with, so switching SUPPLIER
// never sends a half-finished order to the wrong one.

const rechargely = require('./rechargely');
const xash = require('./xash');

const SUPPLIERS = { rechargely, xash };

const activeName = () => (process.env.SUPPLIER || 'rechargely').toLowerCase();

function get(name) {
  const s = SUPPLIERS[String(name || 'rechargely').toLowerCase()];
  if (!s) throw new Error(`Unknown supplier: ${name}`);
  return s;
}
const active = () => get(activeName());

module.exports = { get, active, activeName, OUTCOME: rechargely.OUTCOME };
