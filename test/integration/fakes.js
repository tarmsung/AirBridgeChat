// test/integration/fakes.js
// One local HTTP server pretending to be Rechargely, EcoCash and the WhatsApp
// Graph API. Rechargely outcomes follow its documented test numbers (last
// four digits of the bill reference):
//   0000  pre-auth 14 / HTTP 422  invalid reference
//   0091  pre-auth 91 / HTTP 503  network down
//   0005  auth 79 / HTTP 422      REFUNDED (declined)
//   0009  auth 68 / HTTP 202      PROCESSING
//   0007  auth never answers      (our timeout → UNKNOWN)   [AirBridge-only test case]
//   else  success

const http = require('http');

// Same shape as Rechargely's real GET /public/products/product/all (test mode, Dec 2026)
const P = (id, category, billerName, name, description, currency, extra = {}) => ({
  id, name, description, refName: 'Mobile Number', billFormat: 'format', category, status: 'ACTIVE', billerName,
  currency, productPrice: null, productName: null, providerCode: null, pricingType: 'VARIABLE',
  minAmount: null, maxAmount: null, queryCustomerInfo: false, requiresVoucher: false, maintenance: false, ...extra,
});
const PRODUCTS = [
  P(9, 'AIRTIME', 'Econet Airtime', 'Econet', 'Econet Airtime USD', 'USD', { minAmount: 0.5, maxAmount: 50 }),
  P(12, 'AIRTIME', 'Netone Airtime', 'Netone', 'Netone Airtime USD', 'USD'),
  P(42, 'ELECTRICITY', 'ZESA', 'ZETDC_PPE', 'Prepaid Electricity USD', 'USD',
    { refName: 'Zesa Meter Number', billFormat: 'Token', pricingType: null, minAmount: 1, maxAmount: 100, queryCustomerInfo: true }),
  // Econet bundles come back with billerName "ZOL" but name "Econet USD"
  P(41, 'DATA', 'ZOL', 'Econet USD', 'Private WiFi Bundle 5GB', 'USD',
    { productName: 'Private WiFi Bundle 5GB $9.00', productPrice: 9, pricingType: 'FIXED' }),
  P(157, 'AIRTIME', 'Telecel', 'Telecel', 'Telecel Airtime ZWG', 'ZWG'),
];

function startFakes() {
  const state = {
    sent: [],            // WhatsApp messages: { to, body }
    payments: new Map(), // merchantRef → { amount, status }
    preAuths: new Map(), // preAuthToken → billReference
    calls: [],           // Rechargely calls: { path, body }
    hung: [],
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? (() => { try { return JSON.parse(raw); } catch { return raw; } })() : {};
      const json = (code, obj, headers = {}) => {
        res.writeHead(code, { 'Content-Type': 'application/json', 'X-Rechargely-Livemode': 'false', ...headers });
        res.end(JSON.stringify(obj));
      };
      const url = req.url;

      // ── Rechargely ──
      if (url.startsWith('/rly/')) {
        const path = url.slice(4);
        state.calls.push({ path, body });
        if (path === '/authenticate/api-key') return json(200, { access_token: 'tok', expires_in: 900, livemode: false });
        if (req.headers.authorization !== 'Bearer tok') return json(401, { error: 'unauthorised' });
        if (path === '/public/products/product/all') return json(200, { data: PRODUCTS });
        const last4 = (ref) => String(ref || '').slice(-4);
        if (path === '/transactions/bill-payment/pre-auth') {
          if (last4(body.billReference) === '0000') return json(422, { responseCode: '14', message: 'Invalid account' });
          if (last4(body.billReference) === '0091') return json(503, { responseCode: '91', message: 'Issuer unavailable' });
          const token = `pat-${body.requestId}`;
          state.preAuths.set(token, body.billReference);
          return json(200, { responseCode: '00', preAuthToken: token, customerName: 'T MOYO' });
        }
        if (path === '/transactions/bill-payment/auth') {
          const ref = state.preAuths.get(body.preAuthToken);
          if (!ref) return json(400, { responseCode: '12', message: 'Unknown pre-auth' });
          if (last4(ref) === '0005') return json(422, { responseCode: '79', status: 'REFUNDED' });
          if (last4(ref) === '0009') return json(202, { responseCode: '68', status: 'PROCESSING', reference: 'RLY-P' });
          if (last4(ref) === '0007') { state.hung.push(res); return undefined; } // never answer
          const isMeter = /^\d{11,13}$/.test(ref);
          return json(200, { responseCode: '00', status: 'SUCCESS', reference: `RLY-${ref}`,
            ...(isMeter ? { token: '12345678901234567890', units: '12.5' } : {}) });
        }
        return json(404, {});
      }

      // ── EcoCash ──
      if (url.startsWith('/eco/api/v2/payment/instant/c2b/')) {
        state.payments.set(body.sourceReference, { amount: body.amount, status: 'PENDING', msisdn: body.customerMsisdn });
        return json(200, { status: 'PENDING' });
      }
      if (url.startsWith('/eco/api/v1/transaction/c2b/status/')) {
        const p = state.payments.get(body.sourceReference);
        if (!p) return json(404, { status: 'NOT_FOUND' });
        return json(200, { status: p.status, amount: { amount: p.amount }, ecocashReference: `MP-${body.sourceReference.slice(0, 6)}` });
      }

      // ── WhatsApp Graph ──
      if (/^\/graph\/v[\d.]+\/[^/]+\/messages$/.test(url)) {
        if (body.status !== 'read') state.sent.push({ to: body.to, body });
        return json(200, { messages: [{ id: `wamid.${state.sent.length}` }] });
      }

      return json(404, { error: 'no fake for ' + url });
    });
  });

  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({
      state, base,
      close: () => { state.hung.forEach((r) => r.destroy()); return new Promise((r) => server.close(r)); },
    });
  }));
}

/** Text of a sent message, whatever its type. */
function textOf(m) {
  const b = m.body;
  return b.text?.body || b.interactive?.body?.text || (b.template ? `[template ${b.template.name}]` : '');
}

module.exports = { startFakes, textOf, PRODUCTS };
