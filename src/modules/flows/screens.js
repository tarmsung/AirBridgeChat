// src/modules/flows/screens.js
// Screen logic for the AirBridge order Flow (flow/airbridge_order_flow.json).
// Input:  the decrypted request { version, action, screen, data, flow_token }.
// Output: { screen, data } for the next screen.
//
// All rules come from chat/ordering.js, the same as the text menu.

const ordering = require('../chat/ordering');
const customers = require('../customers/customers');
const sessions = require('./sessions');

const PREAUTH_TIMEOUT_MS = () => Number(process.env.FLOW_PREAUTH_TIMEOUT_MS || 4000); // Meta wants < 1s; keep this short

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const { referenceKind } = require('../catalogue/references');
const KIND_LABELS = { PHONE: 'Mobile number', METER: 'Meter number', SMARTCARD: 'Smartcard number', POLICY: 'Policy number', ACCOUNT: 'Account number' };
const shortLabel = (view) => {
  const l = view.label.replace(/^\w/, (c) => c.toUpperCase());
  return l.length <= 20 ? l : KIND_LABELS[referenceKind(view.product.category)];
};

async function serviceScreen(extra = {}) {
  const categories = (await ordering.categoriesMenu()).map((c) => ({
    id: c.id, title: clip(c.title, 30), description: clip(c.description, 300),
  }));
  return { screen: 'SERVICE', data: { categories, ...extra } };
}

async function productScreen(session, biller, extra = {}) {
  const billers = await ordering.billersMenu(session.category);
  const products = biller
    ? (await ordering.productsMenu(session.category, biller, session.isNew)).map((p) => ({
      id: p.id, title: clip(p.title, 30), description: clip(p.description, 300),
    }))
    : [];
  return {
    screen: 'PRODUCT',
    data: {
      category_title: session.categoryTitle || 'Choose product',
      billers, selected_biller: biller || '', products, has_products: products.length > 0, ...extra,
    },
  };
}

async function detailsScreen(session, extra = {}) {
  const view = await ordering.productView(session.productId, session.isNew);
  if (!view) return serviceScreen({ error_message: 'That product is no longer available' });
  // Start on the way they last paid; a new customer chooses for themselves
  const methods = ordering.paymentMethods();
  const known = methods.find((m) => m.id === (session.payMethod || session.lastMethod));
  const payMethod = known ? known.id : methods.length === 1 ? methods[0].id : '';
  return {
    screen: 'DETAILS',
    data: {
      product_title: clip(view.product.name, 80),
      price_text: view.priceText,
      // Flow input labels are limited to 20 characters
      reference_label: shortLabel(view),
      reference_helper: clip(view.helper, 80),
      reference_init: session.reference || '',
      needs_amount: view.needsAmount,
      pay_methods: methods.map((m) => ({ id: m.id, title: m.title })),
      pay_method_init: payMethod,
      payer_init: session.payer || ordering.localPhone(session.lastPayer || session.waId) || '',
      ...extra,
    },
  };
}

async function handle(req) {
  const { action, screen, data = {}, flow_token: token } = req;

  if (action === 'ping') return { data: { status: 'active' } };
  if (data.error) {
    console.warn('[flows] client error', screen, data.error, data.error_message);
    return { data: { acknowledged: true } };
  }

  const session = await sessions.get(token);
  if (!session) {
    // Unknown or expired token: Meta still expects a screen
    return serviceScreen({ error_message: 'This order form has expired. Close it and send *hi* for a new one.' });
  }

  if (action === 'INIT') return serviceScreen();
  if (action === 'BACK') {
    if (screen === 'DETAILS' || screen === 'PRODUCT') return productScreen(session, session.biller);
    return serviceScreen();
  }
  if (action !== 'data_exchange') return serviceScreen();

  switch (data.action_type) {
    case 'category_selected': {
      const cat = (await ordering.categoriesMenu()).find((c) => c.id === data.category);
      if (!cat) return serviceScreen({ error_message: 'Choose a service' });
      const billers = await ordering.billersMenu(cat.id);
      const only = billers.length === 1 ? billers[0].id : null;
      // A new service asks for a different kind of number: don't carry the last one over
      const changed = session.category && session.category !== cat.id;
      const s = await sessions.update(token, {
        category: cat.id, categoryTitle: cat.title, biller: only, ...(changed ? { reference: '' } : {}),
      });
      return productScreen(s, only);
    }

    case 'biller_selected': {
      const s = await sessions.update(token, { biller: data.biller });
      return productScreen(s, data.biller);
    }

    case 'product_selected': {
      const view = await ordering.productView(data.product, session.isNew);
      if (!view || view.product.category !== session.category) {
        return productScreen(session, data.biller, { error_message: 'Choose a product' });
      }
      const s = await sessions.update(token, { biller: data.biller, productId: view.product.id });
      return detailsScreen(s);
    }

    case 'details_entered': {
      const draftInput = {
        reference: String(data.reference || '').trim(),
        payMethod: String(data.pay_method || '').trim(),
        payer: String(data.payer || data.ecocash || '').trim(),
      };
      if (!draftInput.payMethod && ordering.paymentMethods().length > 1) {
        return detailsScreen(await sessions.update(token, draftInput), { error_message: 'Choose how you want to pay.' });
      }
      const check = await ordering.checkDetails({
        waId: session.waId, productId: session.productId, amount: data.amount,
        ...draftInput, preAuthTimeoutMs: PREAUTH_TIMEOUT_MS(),
      });
      const s = await sessions.update(token, draftInput);
      if (!check.ok) {
        if (check.field === 'product') return productScreen(s, s.biller, { error_message: check.error });
        return detailsScreen(s, { error_message: check.error });
      }
      await sessions.update(token, { draft: check.draft });
      const sum = check.summary;
      return {
        screen: 'CONFIRM',
        data: {
          account_name: sum.accountLine, product_line: sum.productLine, amount_line: sum.amountLine,
          fee_line: sum.feeLine, total_line: sum.totalLine, pay_line: sum.payLine,
          pay_note: sum.payNote, pay_label: sum.payLabel, order_id: token,
        },
      };
    }

    default:
      return serviceScreen();
  }
}

/** Create the Redis session for a Flow about to be sent. */
async function openSession(token, waId) {
  const customer = await customers.upsert(waId);
  const [isNew, last] = await Promise.all([customers.isNew(customer.id), customers.lastPayment(customer.id)]);
  return sessions.set(token, { waId, isNew, lastMethod: last?.method || null, lastPayer: last?.payer || null });
}

module.exports = { handle, openSession };
