// src/modules/chat/menu.js
// Text/list-message ordering menu: the fallback when the WhatsApp Flow isn't
// available (older phones, Flow throttled, or the customer prefers typing).
//
//   CATEGORY → BILLER → PRODUCT → REFERENCE → AMOUNT → PAYMETHOD → PAYER → CONFIRM → AWAITING_PAYMENT
//   (BILLER is skipped when there's one; AMOUNT when the price is fixed;
//    PAYMETHOD when only one way to pay is on; PAYER unless EcoCash/OneMoney/O'mari)
//
// Every handler returns { messages, session } — session null means "end".

const crypto = require('crypto');
const ordering = require('./ordering');
const customers = require('../customers/customers');
const { validateZimPhone } = require('../../shared/phone');
const { validateReference } = require('../catalogue/references');
const payMethods = require('../payments/methods');

const PAGE = 9; // 9 rows + "More…" fits WhatsApp's 10-row list limit
const MAX_INVALID = 3;

const text = (t) => ({ type: 'text', text: t });

/** A list message with paging. Items: [{id, title, description}] */
function listPage(prompt, button, items, page = 0) {
  const start = page * PAGE;
  const rows = items.slice(start, start + PAGE).map((i) => ({ id: i.id, title: i.title, description: i.description }));
  if (items.length > start + PAGE) rows.push({ id: `MORE:${page + 1}`, title: 'More…', description: 'See more options' });
  return { type: 'list', text: prompt, button, sections: [{ rows }] };
}

/** Match a reply to an item: by id (list tap), number, or name. */
function pickItem(items, input, page = 0) {
  const t = String(input || '').trim();
  const byId = items.find((i) => i.id === t);
  if (byId) return byId;
  const n = Number(t);
  if (Number.isInteger(n) && n >= 1) return items[page * PAGE + n - 1] || null;
  const lower = t.toLowerCase();
  return items.find((i) => i.title.toLowerCase() === lower) || null;
}

async function start(phone, notice) {
  const cats = await ordering.categoriesMenu();
  if (cats.length === 0) {
    return { messages: [text('Sorry, AirBridge has nothing on sale right now. Please try again later.')], session: null };
  }
  const intro = `${notice ? `${notice}\n\n` : ''}👋 *AirBridge* — ZESA, bills, airtime and data.\n\nWhat would you like to buy?`;
  return { messages: [listPage(intro, 'Services', cats)], session: { step: 'CATEGORY', page: 0, invalid: 0 } };
}

async function afterCategory(s, category) {
  const billers = await ordering.billersMenu(category.id);
  s.category = category.id; s.categoryTitle = category.title;
  if (billers.length === 1) return afterBiller(s, billers[0]);
  s.step = 'BILLER'; s.page = 0;
  return { messages: [listPage(`*${category.title}* — choose a provider:`, 'Providers', billers)], session: s };
}

async function afterBiller(s, biller) {
  const customer = await customers.upsert(s.phone);
  s.isNew = await customers.isNew(customer.id);
  s.customerId = customer.id;
  s.biller = biller.id; s.billerTitle = biller.title;
  const products = await ordering.productsMenu(s.category, biller.id, s.isNew);
  if (products.length === 1) return afterProduct(s, products[0]);
  s.step = 'PRODUCT'; s.page = 0;
  return { messages: [listPage(`*${biller.title}* — choose a product:`, 'Products', products)], session: s };
}

async function afterProduct(s, item) {
  const view = await ordering.productView(item.id, s.isNew);
  if (!view) return start(s.phone, 'That product is no longer available.');
  s.productId = view.product.id; s.productName = view.product.name;
  s.needsAmount = view.needsAmount; s.label = view.label;
  return askReference(s, view);
}

async function askReference(s, view, error) {
  s.step = 'REFERENCE';
  const saved = await customers.savedReferences(s.customerId, view.product.category, view.product.biller);
  const prompt = `${error ? `❌ ${error}\n\n` : ''}*${view.product.name}* (${view.priceText})\n\nSend the *${view.label}*.`;
  if (saved.length) {
    return { messages: [{ type: 'buttons', text: `${prompt}\nOr tap a saved one:`, buttons: saved.map((r) => ({
      id: `REF:${r.reference}`, title: r.display_name ? `${r.display_name}`.slice(0, 20) : ordering.localPhone(r.reference),
    })) }], session: s };
  }
  return { messages: [text(prompt)], session: s };
}

function askAmount(s, view, error) {
  s.step = 'AMOUNT';
  return { messages: [text(`${error ? `❌ ${error}\n\n` : ''}How much? (${view.priceText})`)], session: s };
}

/** After the details: choose how to pay (skipped when there's only one way). */
function nextAfterDetails(s) {
  if (!s.payMethod) {
    const methods = ordering.paymentMethods();
    if (methods.length > 1) return askPayMethod(s);
    s.payMethod = methods[0].id;
  }
  const method = payMethods.getMethod(s.payMethod);
  if (method && payMethods.needsPayer(method) && !s.ecocash) return askEcocash(s);
  return check(s);
}

function askPayMethod(s, error) {
  s.step = 'PAYMETHOD'; s.page = 0;
  const items = ordering.paymentMethods().map((m) => ({ id: `METHOD:${m.id}`, title: m.title,
    description: { PUSH: 'Approve with your PIN', OTP: 'Pay with a code sent by SMS', CODE: 'Pay with a code in the app', LINK: "Pay on ZB's secure page" }[m.kind] }));
  return { messages: [listPage(`${error ? `❌ ${error}\n\n` : ''}How do you want to pay?`, 'Ways to pay', items)], session: s };
}

async function askEcocash(s, error) {
  s.step = 'ECOCASH';
  const method = payMethods.getMethod(s.payMethod || 'ECOCASH');
  const options = [];
  const last = await customers.lastPayer(s.customerId);
  const fits = (p) => p.valid && (!method.network || p.network === method.network) && (!method.prefix || method.prefix.test(p.normalised));
  const lastOk = last && fits(validateZimPhone(last));
  if (lastOk) options.push(last);
  const own = validateZimPhone(s.phone);
  if (fits(own) && !options.includes(own.normalised)) options.push(own.normalised);
  const prompt = `${error ? `❌ ${error}\n\n` : ''}Which *${method.title} number* will pay?`;
  if (options.length) {
    return { messages: [{ type: 'buttons', text: `${prompt} Tap one or type another.`,
      buttons: options.slice(0, 3).map((n) => ({ id: `PAY:${n}`, title: ordering.localPhone(n) })) }], session: s };
  }
  return { messages: [text(prompt)], session: s };
}

async function check(s) {
  const r = await ordering.checkDetails({
    waId: s.phone, productId: s.productId, reference: s.reference, amount: s.amount,
    payMethod: s.payMethod, payer: s.ecocash,
  });
  if (!r.ok) {
    const view = await ordering.productView(s.productId, s.isNew);
    if (r.field === 'reference') return askReference(s, view, r.error);
    if (r.field === 'amount') return askAmount(s, view, r.error);
    if (r.field === 'payer') { s.ecocash = null; return askEcocash(s, r.error); }
    if (r.field === 'payMethod') { s.payMethod = null; return askPayMethod(s, r.error); }
    return start(s.phone, `❌ ${r.error}`);
  }
  s.step = 'CONFIRM'; s.draft = r.draft;
  return { messages: [{ type: 'buttons', text: ordering.summaryText(r.summary), buttons: [
    { id: 'PAY', title: `Pay ${ordering.usd(r.draft.totalCharge)}` }, { id: 'CANCEL', title: 'Cancel' },
  ] }], session: s };
}

/**
 * Handle one message in the menu.
 * @param {string} phone
 * @param {object} s     - current session (step set)
 * @param {string} input
 */
async function handle(phone, s, input) {
  s.phone = phone;
  const t = String(input || '').trim();
  const more = /^MORE:(\d+)$/.exec(t);

  const previousInvalid = s.invalid || 0;
  s.invalid = 0; // a valid reply resets the count
  const invalid = async (msg) => {
    s.invalid = previousInvalid + 1;
    if (s.invalid >= MAX_INVALID) {
      return { messages: [text('😕 Too many invalid replies. Reply *hi* to start again.')], session: null };
    }
    return { messages: [text(msg)], session: s };
  };

  switch (s.step) {
    case 'CATEGORY': {
      const cats = await ordering.categoriesMenu();
      if (more) { s.page = Number(more[1]); return { messages: [listPage('More services:', 'Services', cats, s.page)], session: s }; }
      const c = pickItem(cats, t, s.page);
      return c ? afterCategory(s, c) : invalid('Please choose a service from the list.');
    }
    case 'BILLER': {
      const billers = await ordering.billersMenu(s.category);
      if (more) { s.page = Number(more[1]); return { messages: [listPage('More providers:', 'Providers', billers, s.page)], session: s }; }
      const b = pickItem(billers, t, s.page);
      return b ? afterBiller(s, b) : invalid('Please choose a provider from the list.');
    }
    case 'PRODUCT': {
      const products = await ordering.productsMenu(s.category, s.biller, s.isNew);
      if (more) { s.page = Number(more[1]); return { messages: [listPage('More products:', 'Products', products, s.page)], session: s }; }
      const p = pickItem(products, t, s.page);
      return p ? afterProduct(s, p) : invalid('Please choose a product from the list.');
    }
    case 'REFERENCE': {
      const view = await ordering.productView(s.productId, s.isNew);
      if (!view) return start(phone, 'That product is no longer available.');
      const candidate = t.startsWith('REF:') ? t.slice(4) : t;
      const ok = validateReference(view.product, candidate);
      if (!ok.ok) {
        const r = await invalid(`❌ ${ok.error}

Please send the ${view.label} again.`);
        return r;
      }
      s.reference = candidate;
      if (s.amount != null || !s.needsAmount) return nextAfterDetails(s);
      return askAmount(s, view);
    }
    case 'AMOUNT': {
      const n = Number(t.replace(/^\$/, ''));
      if (!Number.isFinite(n) || n <= 0) return invalid('Please send the amount as a number, e.g. 5 or 2.50');
      s.amount = n;
      return nextAfterDetails(s);
    }
    case 'PAYMETHOD': {
      const items = ordering.paymentMethods().map((m) => ({ id: `METHOD:${m.id}`, title: m.title }));
      const m = pickItem(items, t, 0);
      if (!m) return invalid('Please choose how you want to pay from the list.');
      s.payMethod = m.id.slice(7); s.ecocash = null;
      return nextAfterDetails(s);
    }
    case 'ECOCASH': {
      s.ecocash = t.startsWith('PAY:') ? t.slice(4) : t;
      return check(s);
    }
    case 'CONFIRM': {
      const yes = ['PAY', '1', 'yes', 'pay'].includes(t) || t.toLowerCase() === 'yes';
      const no = ['CANCEL', '0', 'no'].includes(t) || t.toLowerCase() === 'no';
      if (no) return { messages: [text('🚫 Order cancelled. Reply *hi* to start again.')], session: null };
      if (!yes) return invalid('Tap *Pay* to pay, or *Cancel*.');
      const merchantRef = crypto.randomUUID();
      const placed = await ordering.placeOrder(s.draft, merchantRef);
      if (!placed.ok) return { messages: [text(placed.text)], session: null };
      return { messages: placed.messages, session: { step: 'AWAITING_PAYMENT', merchantRef, awaitOtp: placed.awaitOtp } };
    }
    default:
      return start(phone);
  }
}

module.exports = { start, handle, listPage, pickItem };
