// src/modules/chat/ordering.js
// The order rules, shared by the WhatsApp Flow (modules/flows) and the
// text/list menu (chat/menu.js), so both ways of ordering behave the same.
//
//   menus      → categoriesMenu, billersMenu, productsMenu, productView
//   check      → checkDetails: reference format, amount limits, payment method
//                and wallet number, float cover, supplier status, then pre-auth
//   place      → placeOrder: save the PENDING order and start the payment
//                (EcoCash Direct, ZB Smile & Pay, or Xash collections)
//   code       → submitOtp: the code an O'mari customer sends us

const crypto = require('crypto');
const redis = require('../../shared/redis');
const { settings } = require('../../shared/config');
const { validateZimPhone } = require('../../shared/phone');
const catalogue = require('../catalogue/catalogue');
const { validateReference, referenceLabel, referenceKind } = require('../catalogue/references');
const suppliers = require('../fulfilment/supplier');
const wallet = require('../wallet/wallet');
const orders = require('../orders/orders');
const customers = require('../customers/customers');
const { initiatePayment } = require('../payments-ecocash/ecocash');
const smilepay = require('../payments/smilepay');
const xashPay = require('../payments/xashCollections');
const { reconcilePayment } = require('../payments/reconcile');
const payMethods = require('../payments/methods');
const { alertOps } = require('../alerts/ops');

const SUPPLIER_DOWN_KEY = 'supplier:down';
const usd = (n) => `$${Number(n).toFixed(2)}`;
const localPhone = (n) => (n && String(n).startsWith('263') ? `0${String(n).slice(3)}` : n);

// ─── Menus ───────────────────────────────────────────────────────────────────

// Every menu is shown in alphabetical order of what the customer sees
// (numbers inside names sort naturally: 2GB before 10GB)
const byTitle = (a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base', numeric: true });

async function categoriesMenu() {
  const cats = await catalogue.listCategories();
  const out = [];
  for (const c of cats) {
    const billers = await catalogue.listBillers(c.category);
    out.push({
      id: c.category, title: c.display_name,
      description: billers.map((b) => catalogue.billerTitle(b.biller)).join(', ').slice(0, 72),
    });
  }
  return out.sort(byTitle);
}

async function billersMenu(category) {
  return (await catalogue.listBillers(category)).map((b) => ({ id: b.biller, title: catalogue.billerTitle(b.biller) })).sort(byTitle);
}

function priceText(product, limits) {
  if (catalogue.isQuoted(product)) return 'We show the amount due before you pay';
  if (catalogue.isMonthly(product)) return `${usd(product.fixed_price)} for 1 month`;
  return product.fixed_price != null
    ? usd(product.fixed_price)
    : `Any amount from ${usd(limits.min)} to ${usd(limits.max)}`;
}

async function productsMenu(category, biller, isNew = true) {
  // Titles get cut short in menus (24 chars in lists, 30 in the Flow), so a long
  // name is repeated in full after the price
  return (await catalogue.listProducts(category, biller)).map((p) => {
    const price = priceText(p, catalogue.amountLimits(p, isNew));
    return { id: String(p.id), title: p.name, description: p.name.length > 24 ? `${price} · ${p.name}` : price };
  }).sort(byTitle);
}

/** What the details step needs to show for a product, or null if it's not sellable. */
async function productView(productId, isNew) {
  const product = await catalogue.getSellable(productId);
  if (!product) return null;
  const limits = catalogue.amountLimits(product, isNew);
  const label = referenceLabel(product);
  const kind = referenceKind(product.category);
  return {
    product, limits, label,
    priceText: priceText(product, limits),
    needsAmount: product.fixed_price == null && !catalogue.isQuoted(product),
    helper: kind === 'PHONE' ? `The number to top up, e.g. 0771234567`
      : kind === 'METER' ? 'Your ZESA prepaid meter number'
        : kind === 'SMARTCARD' ? 'The number on your smartcard' : 'As shown on your bill or card',
  };
}

// ─── Check details + pre-auth ────────────────────────────────────────────────

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve({ outcome: 'TIMEOUT' }), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Validate what the customer entered and run pre-auth.
 * @param {object} d
 * @param {string} d.waId            - customer's WhatsApp number (2637…)
 * @param {string|number} d.productId
 * @param {string} d.reference
 * @param {string|number} [d.amount] - ignored for fixed-price products
 * @param {string} [d.payMethod]     - ECOCASH, ONEMONEY, INNBUCKS, OMARI, SMILECASH or CARD
 * @param {string} [d.payer]         - wallet number, for EcoCash and OneMoney
 * @param {string} [d.ecocash]       - older name for payer
 * @param {number} [d.preAuthTimeoutMs] - give up waiting (the worker pre-auths later)
 * @returns {Promise<{ok:false, field, error} | {ok:true, draft, summary}>}
 */
async function checkDetails(d) {
  const customer = await customers.upsert(d.waId);
  const isNew = await customers.isNew(customer.id);
  const view = await productView(d.productId, isNew);
  if (!view) return { ok: false, field: 'product', error: 'That product is no longer available. Please choose again.' };
  const { product, limits } = view;

  const ref = validateReference(product, d.reference);
  if (!ref.ok) return { ok: false, field: 'reference', error: ref.error };

  const method = payMethods.getMethod(d.payMethod || 'ECOCASH');
  if (!method) return { ok: false, field: 'payMethod', error: 'Choose how you want to pay.' };
  let payerNumber = null;
  if (payMethods.needsPayer(method)) {
    const payer = validateZimPhone(d.payer ?? d.ecocash);
    if (!payer.valid || (method.network && payer.network !== method.network)) {
      return { ok: false, field: 'payer',
        error: `Enter the ${payMethods.NETWORK_TITLE[method.network] || 'mobile'} number registered for ${method.title}.` };
    }
    if (method.prefix && !method.prefix.test(payer.normalised)) {
      return { ok: false, field: 'payer', error: `${method.title} payments need a number starting ${method.prefixText}.` };
    }
    payerNumber = payer.normalised;
  }

  const supplier = suppliers.active();
  const { OUTCOME } = suppliers;
  // For a quoted product the supplier tells us the amount, so it's checked after the quote
  const quoted = catalogue.isQuoted(product);
  let amount = quoted ? null
    : product.fixed_price != null ? Number(product.fixed_price) : Math.round(Number(d.amount) * 100) / 100;
  if (!quoted && (!Number.isFinite(amount) || amount < limits.min || amount > limits.max)) {
    return { ok: false, field: 'amount', error: `Amount must be ${usd(limits.min)} to ${usd(limits.max)}.` };
  }

  if (await redis.get(SUPPLIER_DOWN_KEY)) {
    return { ok: false, field: 'product', error: `${product.name} isn't available right now. Please try again in a few minutes.` };
  }
  const covered = async (usdAmount) => payMethods.selfFunding(payMethods.provider(), supplier.name) || wallet.canCover(usdAmount);
  const walletShort = async () => {
    await wallet.evaluate().catch(() => {});
    await alertOps({ key: 'wallet:order-refused', cooldownSeconds: 600, subject: 'Orders refused: wallet low',
      message: `🛑 A $${amount.toFixed(2)} order was refused because the ${supplier.title} wallet can't cover it. Top up.` });
    return { ok: false, field: 'product', error: `Sorry, ${product.name} is temporarily unavailable. Please try later.` };
  };
  if (!quoted && !(await covered(amount))) return walletShort();

  const draft = {
    customerId: customer.id, waId: d.waId, productId: product.id, productName: product.name,
    category: product.category, biller: product.biller, billReference: ref.value, referenceDisplay: ref.display,
    referenceLabel: view.label, supplier: supplier.name, payerNumber, paymentMethod: method.id, customerMobile: d.waId,
    requestId: null, preAuthToken: null, preAuthAt: null, billerCustomerName: null,
  };

  // Pre-auth: catches a wrong number/meter before EcoCash takes any money
  const requestId = crypto.randomUUID();
  const r = await withTimeout(supplier.preAuth({
    requestId, productId: product.id, amount, billReference: ref.value, customerMobile: d.waId,
  }), d.preAuthTimeoutMs || settings.rechargelyTimeoutMs());

  if (r.responseCode === 'PRICE_CHANGED') {
    return { ok: false, field: 'product', error: `The price of ${product.name} just changed. Please choose it again in a little while.` };
  }
  if (r.outcome === OUTCOME.INVALID) {
    return { ok: false, field: 'reference',
      error: `The ${view.label} wasn't accepted by ${catalogue.billerTitle(product.biller)}. Please check it and try again.` };
  }
  if (r.outcome === OUTCOME.UNAVAILABLE) {
    // Xash says whether the whole account is affected or just this one provider
    if (r.supplierWide ?? (r.httpStatus >= 500 || r.responseCode === '91')) {
      await redis.set(SUPPLIER_DOWN_KEY, '1', 'EX', settings.supplierDownMinutes() * 60);
      await alertOps({ key: 'supplier:down', cooldownSeconds: 900, subject: `${supplier.title} unavailable`,
        message: `⚠️ ${supplier.title} pre-auth failed (HTTP ${r.httpStatus} code ${r.responseCode}). New orders paused for ${settings.supplierDownMinutes()} min.` });
    } else if (r.needsOps) {
      await alertOps({ key: `supplier:${r.responseCode}`, cooldownSeconds: 900, subject: `${supplier.title}: ${r.responseCode}`,
        message: `⚠️ An order for ${product.name} was refused by ${supplier.title}: ${r.responseCode} ${r.message || ''}` });
    }
    return { ok: false, field: 'product', error: `${product.name} isn't available right now. Please try again in a few minutes.` };
  }
  if (quoted) {
    if (r.outcome !== OUTCOME.OK) return { ok: false, field: 'reference', error: `${catalogue.billerTitle(product.biller)} is slow to answer. Please try again.` };
    amount = r.amount;
    if (!(amount > 0) || amount > limits.max) {
      return { ok: false, field: 'product', error: `The amount due is ${usd(amount)}, which is over your ${usd(limits.max)} limit for one order.` };
    }
    if (!(await covered(amount))) return walletShort();
  }
  const fee = catalogue.feeFor(product, amount);
  Object.assign(draft, { amount, fee, totalCharge: Number((amount + fee).toFixed(2)) });

  if (r.outcome === OUTCOME.OK) {
    Object.assign(draft, { requestId, preAuthToken: r.preAuthToken, preAuthAt: Date.now(),
      billerCustomerName: r.customerName ? String(r.customerName).slice(0, 200) : null });
  }
  // TIMEOUT: carry on; the worker pre-auths before auth, and refunds if it fails

  return {
    ok: true, draft,
    summary: {
      accountLine: draft.billerCustomerName ? `Account: ${draft.billerCustomerName}`
        : draft.preAuthToken ? 'Details checked with the provider'
          : 'Details will be checked before your order is sent',
      productLine: `${product.name} to ${ref.display}`,
      amountLine: `Amount: ${usd(amount)}`,
      feeLine: `Fee: ${usd(fee)}`,
      totalLine: `Total: ${usd(draft.totalCharge)}`,
      payLine: payerNumber ? `Pay with ${method.title} ${localPhone(payerNumber)}` : `Pay with ${method.title}`,
      payNote: {
        PUSH: `After you tap Pay, approve the ${method.title} prompt on your phone.`,
        OTP: `After you tap Pay, ${method.title} texts you a code. Send it to us in this chat.`,
        CODE: 'After you tap Pay, we send you an InnBucks code to enter in the app.',
        LINK: "After you tap Pay, we send you a link to pay on ZB's secure page.",
      }[method.kind],
      payLabel: `Pay ${usd(draft.totalCharge)} with ${method.title}`.slice(0, 35),
    },
  };
}

/** Text version of the summary for chat. */
function summaryText(summary) {
  return `📋 *Check before you pay*\n\n*${summary.accountLine}*\n${summary.productLine}\n` +
    `${summary.amountLine}\n${summary.feeLine}\n*${summary.totalLine}*\n${summary.payLine}`;
}

// ─── Place the order ─────────────────────────────────────────────────────────

const TEST_NOTE = '🧪 *Test payment* — no real money moves.';

/** Start the payment with the order's gateway; returns the messages for the customer. */
async function startPayment(draft, merchantRef, method) {
  const description = `AirBridge ${draft.productName} ${draft.referenceDisplay}`.slice(0, 100);
  const total = usd(draft.totalCharge);
  const expires = `⏳ Expires in ${settings.paymentTimeoutMinutes()} minutes · Ref: ${merchantRef.slice(0, 8)}`;

  if (payMethods.provider() === 'xash') return startXashPayment(draft, merchantRef, method, { total, expires });
  if (payMethods.provider() !== 'smilepay') {
    await initiatePayment({ merchantRef, customerPhone: draft.payerNumber, amount: draft.totalCharge, description });
    return [{ type: 'text', text: `⏳ *Approve the payment on your phone*\n\nAn EcoCash prompt for *${total}* has been sent to ` +
      `${localPhone(draft.payerNumber)}.\n\n🔖 Ref: ${merchantRef}\n⏳ Expires in ${settings.paymentTimeoutMinutes()} minutes` }];
  }

  const p = await smilepay.startPayment({
    orderReference: merchantRef, amount: draft.totalCharge, method: method.id, payerMobile: draft.payerNumber, description,
  });
  await orders.setPaymentRef(merchantRef, p && p.reference);
  const sim = smilepay.simulated();
  const head = sim ? `${TEST_NOTE}\n\n` : '';
  const link = (text, button) => ({ type: 'cta_url', text, button, url: p.redirectUrl });

  if (method.kind === 'PUSH') {
    const text = `${head}⏳ *Approve the payment on your phone*\n\nA ${method.title} prompt for *${total}* has been sent to ` +
      `${localPhone(draft.payerNumber)}. Enter your PIN to pay.\n\n${expires}`;
    return sim ? [link(`${text}\n\nThis test sends no real prompt: tap below to see it.`, `Open ${method.title}`)]
      : [{ type: 'text', text }];
  }
  if (method.kind === 'CODE') {
    const text = `${head}🔢 *Your InnBucks payment code*\n\n*${p.paymentCode}*\n\n` +
      `Open InnBucks, choose Pay, and enter this code to pay *${total}*.\n\n${expires}`;
    return sim ? [link(`${text}\n\nIn this test, tap below to play the InnBucks app.`, 'Open InnBucks')]
      : [{ type: 'text', text }];
  }
  return [link(`${head}💳 *Pay ${total} with ${method.title}*\n\nTap the button to finish on ZB's secure Smile & Pay page. ` +
    `You never type card or wallet details in this chat.\n\n${expires}`, `Pay ${total}`)];
}

/** Xash collections. Throws only when the customer certainly can't be charged. */
async function startXashPayment(draft, merchantRef, method, { total, expires }) {
  const { collection: c } = await xashPay.start({
    orderRef: merchantRef, method: method.id, amount: draft.totalCharge, phone: draft.payerNumber || draft.waId,
  });
  const text = (t) => [{ type: 'text', text: t }];
  if (!c) {
    return text(`⏳ *${method.title} is slow to answer*\n\nIf you get a request to pay *${total}*, go ahead: we'll see it and send your order. ` +
      `If nothing comes, reply *cancel* and try again.\n\n${expires}`);
  }
  await orders.setPaymentRef(merchantRef, c.id);
  if (c.status === 'failed') throw new xashPay.PaymentRefused(c.failure_code || 'FAILED');

  const test = xashPay.isTest();
  const head = test ? `${TEST_NOTE}\n\n` : '';
  if (method.kind === 'OTP') {
    return text(`${head}🔢 *Send us your ${method.title} code*\n\n${method.title} is texting a code to ${localPhone(draft.payerNumber)}. ` +
      `Reply here with that code to pay *${total}*.\n\nOnly send a code for a payment you started here.` +
      `${test ? '\n\nIn this test no SMS is sent: the code is *12345*.' : ''}\n\n${expires}`);
  }
  const auto = test ? '\n\nIn this test you do nothing: it is paid by itself in a minute or two.' : '';
  if (method.kind === 'CODE') {
    return text(`${head}🔢 *Your InnBucks payment code*\n\n*${c.next_action?.code || ''}*\n\n` +
      `Open InnBucks, choose Pay, and enter this code to pay *${total}*.${auto}\n\n${expires}`);
  }
  return text(`${head}⏳ *Approve the payment on your phone*\n\nAn ${method.title} prompt for *${total}* has been sent to ` +
    `${localPhone(draft.payerNumber)}. Enter your PIN to pay.${auto}\n\n${expires}`);
}

/**
 * The code an O'mari customer sent us in the chat.
 * @returns {Promise<string|null>} a reply, or null when the result was already sent
 */
async function submitOtp(merchantRef, otp) {
  const order = await orders.getByRef(merchantRef);
  if (!order || order.status !== orders.STATUS.PENDING) return 'That payment is already finished. Reply *hi* to start a new order.';
  let result;
  try {
    result = await xashPay.confirm(order, otp);
  } catch (err) {
    console.error(`[XashPay] confirm ${merchantRef}: ${err.message}`);
    result = 'SENT'; // it may have arrived: look at the payment itself
  }
  if (result === 'WRONG') return "❌ That code isn't right, or it has expired. Send the latest code you received, or reply *cancel*.";
  if (result === 'RETRY') return "⏳ O'mari isn't ready yet. Please send the code again in a few seconds.";
  const outcome = await reconcilePayment(merchantRef, { by: 'chat.otp' });
  return ['PAID', 'FAILED', 'SKIPPED'].includes(outcome) ? null : "⏳ Thank you. We're confirming your payment and will message you shortly.";
}

/**
 * Save the PENDING order and start the payment.
 * @param {object} draft        - from checkDetails()
 * @param {string} merchantRef  - order id (the gateway's order reference)
 * @returns {Promise<{ok: boolean, messages: object[], text: string, awaitOtp?: boolean}>} what to send the
 *   customer; awaitOtp when their next message should be a payment code
 */
async function placeOrder(draft, merchantRef) {
  const fail = (text) => ({ ok: false, text, messages: [{ type: 'text', text }] });
  // Re-check: product, price and wallet may have changed since the summary
  const product = await catalogue.getSellable(draft.productId);
  if (!product || (product.fixed_price != null && Number(product.fixed_price) !== Number(draft.amount))) {
    return fail('⚠️ That product or its price changed. Reply *hi* to start again.');
  }
  const selfFunded = payMethods.selfFunding(payMethods.provider(), draft.supplier);
  if (!selfFunded && !(await wallet.canCover(draft.amount))) return fail(`Sorry, ${product.name} is temporarily unavailable. Please try later.`);
  const method = payMethods.getMethod(draft.paymentMethod || 'ECOCASH');
  if (!method) return fail("That way to pay isn't available right now. Reply *hi* to choose another.");

  await orders.create({ ...draft, merchantRef, paymentMethod: method.id, paymentProvider: payMethods.provider() });
  try {
    const messages = await startPayment(draft, merchantRef, method);
    return { ok: true, messages, text: messages.map((m) => m.text).join('\n\n'), awaitOtp: method.kind === 'OTP' };
  } catch (err) {
    console.error(`[Order] Payment start failed for ${merchantRef}: ${err.message}`);
    await orders.transition(merchantRef, orders.STATUS.PENDING, orders.STATUS.FAILED, {
      by: 'ordering', meta: { error: `${method.title} payment could not be started` },
    });
    if (err.code === 'LIMIT_EXCEEDED' || err.code === 'COLLECTION_METHOD_UNAVAILABLE') {
      return fail(`❌ ${method.title} can't take this payment right now. You have not been charged. Reply *hi* to try another way to pay or a smaller amount.`);
    }
    return fail(`❌ We couldn't start the ${method.title} payment. You have not been charged. Reply *hi* to try again.`);
  }
}

module.exports = {
  paymentMethods: payMethods.enabledMethods,
  categoriesMenu, billersMenu, productsMenu, productView, checkDetails, summaryText, placeOrder, submitOtp,
  localPhone, usd, SUPPLIER_DOWN_KEY,
};
