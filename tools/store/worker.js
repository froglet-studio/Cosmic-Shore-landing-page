/**
 * The store's checkout (www.froglet.games/store/): a Cloudflare Worker that opens Stripe's payment page, hears from
 * Stripe that a payment went through, gives the buyer a code and the PC download, and records refunds and withdrawals.
 * Setup, settings and what to do by hand: README.md in this folder. Tests: node --test tools/store/worker.test.js
 *
 *   POST /checkout        the Buy button: checks the price shown is Stripe's price, returns Stripe's payment page
 *   GET  /return          where Stripe sends a buyer who paid: makes the order, then goes to /store/order/#k=<key>
 *   POST /stripe/webhook  Stripe's own word on payments, refunds and disputes (signed)
 *   POST /order           the order page: the order for a key
 *   GET  /download        the PC build, for a signed link that expires
 *   POST /withdraw        "Withdraw from contract here"; the team then refunds in Stripe
 *   POST /redeem          the game, at start: does this code open the game, and what is on it
 *   POST /codes           the team's private page (/store/codes/): make, list and switch off codes that were not sold
 *   GET  /check           whether each setting is present (never a value), for fixing a setup
 *
 * Kept safe by:
 * - The order is made from Stripe's answer only, never from anything the browser says it paid.
 * - The order number, code and key are worked out from the Stripe session and ORDER_SECRET, so the return page and the
 *   webhook, in any order and any number of times, make the same one order.
 * - The key is in the address after the #, which browsers send to no server. The database holds no key.
 * - Sales sent to Froglet Analytics are signed, because that server's key is public and anyone could post a fake one.
 *   They carry a scrambled reference, never the email or the order number.
 */

// What each tier in _data/store.yml gives, and the setting holding its Stripe Price ID.
const TIERS = {
  one: { item: '1 Episode Token', tokens: 1, lifetime: false, price: 'PRICE_ONE' },
  twelve: { item: '12 Episode Tokens', tokens: 12, lifetime: false, price: 'PRICE_TWELVE' },
  lifetime: { item: 'Lifetime access', tokens: 0, lifetime: true, price: 'PRICE_LIFETIME' },
};
const STRIPE_VERSION = '2025-03-31.basil';      // the first version with Managed Payments
const WEBHOOK_TOLERANCE_S = 300;
const DOWNLOAD_LINK_MS = 12 * 3600 * 1000;      // long enough to resume a slow download
const PLAYERS_PER_CODE = 3;                     // a reinstall can give the same person a new player id
const VISIT_KEPT_MS = 14 * 86400 * 1000;        // a slow bank payment can take days to clear
const OUTBOX_TRIES = 50;
const REQUIRED = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'PRICE_ONE', 'PRICE_TWELVE', 'PRICE_LIFETIME',
  'ORDER_SECRET', 'SITE_URL', 'ALLOWED_ORIGIN', 'ADMIN_KEY', 'RESEND_API_KEY', 'STORE_FROM', 'SUPPORT_EMAIL', 'BUILD_KEY',
  'ANALYTICS_URL', 'ANALYTICS_KEY', 'ANALYTICS_SIGNING_SECRET'];

const setting = (env, name) => String(env[name] || '').trim();

class Refuse extends Error {        // an answer meant for the buyer's eyes
  constructor(status, message) { super(message); this.status = status; }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    const cors = corsHeaders(request, env);
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
      if (route === 'POST /stripe/webhook') return await webhook(request, env, ctx);
      if (route === 'GET /return') return await returned(url, env, ctx);
      if (route === 'GET /download' || route === 'HEAD /download') return await download(request, url, env, ctx);
      if (route === 'GET /check') return json(check(env));
      if (route === 'POST /redeem') return await redeem(await readJson(request), env);     // the game sends no Origin
      if (['POST /checkout', 'POST /codes', 'POST /order', 'POST /withdraw'].includes(route)) {
        if (!cors) return json({ message: 'This page is not one of ours.' }, 403);
        const body = await readJson(request);
        const act = { '/checkout': checkout, '/order': showOrder, '/withdraw': withdraw, '/codes': codes }[url.pathname];
        return json(await act(body, env, ctx, url, request), 200, cors);
      }
      return json({ message: 'Not found.' }, 404, cors || {});
    } catch (err) {
      if (err instanceof Refuse) return json({ message: err.message }, err.status, cors || {});
      console.error(route, err && err.stack ? err.stack : err);
      return json({}, 500, cors || {});
    }
  },
};

// ── Small pieces ──────────────────────────────────────────────

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 4000) throw new Refuse(413, 'That is too long.');
  let body;
  try { body = JSON.parse(text); } catch (e) { body = null; }
  if (!body || typeof body !== 'object') throw new Refuse(400, 'That request was not readable.');
  return body;
}

// A leading "https://*." in ALLOWED_ORIGIN allows any subdomain, for branch previews.
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  let host;
  try { host = new URL(origin); } catch (e) { return null; }
  const ok = setting(env, 'ALLOWED_ORIGIN').split(',').map((s) => s.trim()).filter(Boolean).some((a) => (
    a.startsWith('https://*.') ? host.protocol === 'https:' && host.hostname.endsWith(a.slice('https://*'.length)) : origin === a));
  return ok ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST', 'Access-Control-Max-Age': '86400' } : null;
}

const bytes = (text) => new TextEncoder().encode(text);

async function hmac(secret, text) {
  if (!secret) throw new Error('a signing secret is not set');
  const key = await crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(text)));
}
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

// Letters and digits that are not mistaken for each other when read aloud or typed (no I, L, O or U).
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const letters = (b, n) => Array.from(b.slice(0, n), (x) => ALPHABET[x & 31]).join('');

function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const secret = (env) => setting(env, 'ORDER_SECRET');
const orderId = async (env, sessionId) => `CS-${letters(await hmac(secret(env), `order:${sessionId}`), 10)}`;
const orderKey = async (env, id) => `${id}.${hex(await hmac(secret(env), `key:${id}`))}`;
const orderRef = async (env, id) => `r_${hex(await hmac(secret(env), `ref:${id}`)).slice(0, 24)}`;
async function orderCode(env, sessionId) {
  return codeFrom(await hmac(secret(env), `code:${sessionId}`));
}
function codeFrom(b) {
  const c = letters(b, 16);
  return `FROG-${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8, 12)}-${c.slice(12)}`;
}

async function stripe(env, method, path, form) {
  const r = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${setting(env, 'STRIPE_SECRET_KEY')}`, 'Stripe-Version': STRIPE_VERSION,
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw Object.assign(new Error(`Stripe ${method} ${path.split('?')[0]}: ${r.status} ${(out.error && (out.error.code || out.error.message)) || ''}`), { stripe: r.status });
  }
  return out;
}

function check(env) {
  const report = { worker: 'cosmic-shore-store', sales_open: setting(env, 'SALES_OPEN') === 'yes' };
  for (const name of REQUIRED) report[name] = !!setting(env, name);
  report.DB = !!env.DB;
  report.BUILDS = !!env.BUILDS;
  report.stripe_mode = /^(sk|rk)_live_/.test(setting(env, 'STRIPE_SECRET_KEY')) ? 'live' : 'test';
  report.codes_ready = report.DB && ['ORDER_SECRET', 'ADMIN_KEY', 'ALLOWED_ORIGIN'].every((name) => report[name]);
  report.ready = REQUIRED.every((name) => report[name]) && report.DB && report.BUILDS;
  return report;
}

// ── Buying ────────────────────────────────────────────────────

async function checkout(body, env, ctx, url) {
  const tier = Object.hasOwn(TIERS, body.tier) ? TIERS[body.tier] : null;
  if (!tier) throw new Refuse(400, 'Please pick one of the items on the store page.');
  if (setting(env, 'SALES_OPEN') !== 'yes') throw new Refuse(403, 'Sales are not open yet.');
  if (body.licence !== true || typeof body.terms !== 'string' || !/^[\w.-]{1,40}$/.test(body.terms)) {
    throw new Refuse(400, 'Please tick both boxes to continue.');
  }
  // The buyer pays what the page showed, or nothing: a page left open past a price change is told to reload.
  const priceId = setting(env, tier.price);
  const price = await stripe(env, 'GET', `prices/${encodeURIComponent(priceId)}`);
  if (!price.active || price.unit_amount !== body.cents || price.currency !== 'usd') {
    throw new Refuse(409, 'The price has changed. Please reload the page and try again.');
  }
  const site = setting(env, 'SITE_URL').replace(/\/+$/, '');
  const session = await stripe(env, 'POST', 'checkout/sessions', {
    mode: 'payment',
    'managed_payments[enabled]': 'true',
    'line_items[0][price]': priceId,
    'line_items[0][quantity]': '1',
    'metadata[tier]': body.tier,
    'metadata[terms]': body.terms,
    success_url: `${url.origin}/return?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${site}/store/`,
  });
  const now = Date.now();
  const visit = typeof body.visit === 'string' && /^s_[\w]{8,60}$/.test(body.visit) ? body.visit : '';
  await env.DB.batch([
    env.DB.prepare('DELETE FROM visits WHERE created_ms < ?').bind(now - VISIT_KEPT_MS),
    ...(visit ? [env.DB.prepare('INSERT OR IGNORE INTO visits(session_id, visit, created_ms) VALUES(?,?,?)').bind(session.id, visit, now)] : []),
  ]);
  return { url: session.url };
}

// Make the order for a paid Stripe session. Safe to call again: the second call changes nothing.
async function fulfil(session, env, ctx) {
  const tier = Object.hasOwn(TIERS, (session.metadata || {}).tier || '') ? session.metadata.tier : null;
  if (!tier) return null;                                  // a payment made for something else on the same account
  const id = await orderId(env, session.id);
  const buyer = session.customer_details || {};
  const created = session.created * 1000;
  const country = (buyer.address && buyer.address.country) || '';
  const livemode = session.livemode === true;
  const seen = await env.DB.prepare('SELECT visit FROM visits WHERE session_id = ?').bind(session.id).first();
  const event = await sale('purchase_completed', env, { id, tier, livemode }, created, {
    cents: session.amount_subtotal, currency: session.currency, buyer_country: country,
  }, seen ? seen.visit : '');
  // One transaction. The event is queued only if the order is new, so it goes first.
  await env.DB.batch([
    env.DB.prepare('INSERT INTO outbox(id, body, tries) SELECT ?, ?, 0 WHERE NOT EXISTS (SELECT 1 FROM orders WHERE id = ?)')
      .bind(`purchase:${id}`, JSON.stringify(event), id),
    env.DB.prepare('INSERT OR IGNORE INTO orders(id, session_id, payment_intent, tier, cents, total_cents, currency, country,'
      + " email, code, terms, livemode, status, created_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'paid',?)")
      .bind(id, session.id, session.payment_intent || '', tier, session.amount_subtotal, session.amount_total, session.currency,
        country, (buyer.email || '').trim().toLowerCase(), await orderCode(env, session.id), (session.metadata || {}).terms || '',
        livemode ? 1 : 0, created),
    env.DB.prepare('DELETE FROM visits WHERE session_id = ?').bind(session.id),
  ]);
  ctx.waitUntil(flushOutbox(env));
  return id;
}

async function returned(url, env, ctx) {
  const site = setting(env, 'SITE_URL').replace(/\/+$/, '');
  const go = (hash) => new Response(null, { status: 303,
    headers: { Location: `${site}/store/order/${hash}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  const sessionId = url.searchParams.get('session_id') || '';
  if (!/^cs_\w{10,200}$/.test(sessionId)) return go('');
  let session;
  try {
    session = await stripe(env, 'GET', `checkout/sessions/${sessionId}`);
  } catch (err) {
    if (err.stripe === 404) return go('');
    console.error('return', err.message);
    return go('#pending');                                 // paid or not, the webhook decides and the email follows
  }
  if (session.payment_status !== 'paid') return go('#pending');
  const id = await fulfil(session, env, ctx);
  if (!id) return go('');
  ctx.waitUntil(sendOrderEmail(id, env).catch((err) => console.error('order email', err.message)));   // the webhook tries again
  return go(`#k=${await orderKey(env, id)}`);
}

// ── Stripe's word ─────────────────────────────────────────────

async function verified(request, env) {
  const text = await request.text();
  const parts = (request.headers.get('Stripe-Signature') || '').split(',').map((p) => p.trim().split('='));
  const t = (parts.find(([k]) => k === 't') || [])[1];
  if (!t || !(Math.abs(Date.now() / 1000 - Number(t)) <= WEBHOOK_TOLERANCE_S)) return null;
  const expected = hex(await hmac(setting(env, 'STRIPE_WEBHOOK_SECRET'), `${t}.${text}`));
  return parts.some(([k, v]) => k === 'v1' && v && same(v, expected)) ? JSON.parse(text) : null;
}

async function webhook(request, env, ctx) {
  const event = await verified(request, env);
  if (!event) return json({ message: 'bad signature' }, 400);
  const o = event.data.object;
  // An error here answers 500, and Stripe sends the event again for up to three days.
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (o.payment_status === 'paid') {
      const id = await fulfil(o, env, ctx);
      if (id) await sendOrderEmail(id, env);
    }
  } else if (event.type === 'charge.refunded') {
    if (o.refunded === true) await close(o.payment_intent, 'refunded', 'refund', event.created * 1000, env);
    else await env.DB.prepare('UPDATE orders SET refunded_cents = ? WHERE payment_intent = ?').bind(o.amount_refunded, o.payment_intent || '-').run();
  } else if (event.type === 'charge.dispute.created') {
    await env.DB.prepare("UPDATE orders SET status = 'disputed' WHERE payment_intent = ? AND status = 'paid'").bind(o.payment_intent || '-').run();
  } else if (event.type === 'charge.dispute.closed') {
    if (o.status === 'lost') await close(o.payment_intent, 'refunded', 'dispute', event.created * 1000, env);
    else await env.DB.prepare("UPDATE orders SET status = 'paid' WHERE payment_intent = ? AND status = 'disputed'").bind(o.payment_intent || '-').run();
  }
  ctx.waitUntil(flushOutbox(env));
  return json({ received: true });
}

// The money went back: the code and the download stop.
async function close(paymentIntent, status, reason, at, env) {
  const order = await env.DB.prepare('SELECT * FROM orders WHERE payment_intent = ?').bind(paymentIntent || '-').first();
  if (!order) {
    // Refunded before its order arrived (Stripe does not promise an order of events), or not from this store.
    console.error('refund for a payment with no order here');
    return;
  }
  if (order.status === status) return;
  const event = await sale('purchase_refunded', env, order, at, { cents: order.cents, currency: order.currency, reason });
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO outbox(id, body, tries) VALUES(?,?,0)').bind(`refund:${order.id}`, JSON.stringify(event)),
    env.DB.prepare('UPDATE orders SET status = ?, refunded_cents = total_cents WHERE id = ?').bind(status, order.id),
  ]);
}

// ── The buyer's order ─────────────────────────────────────────

async function showOrder(body, env, ctx, url) {
  const key = typeof body.key === 'string' ? body.key.trim() : '';
  const id = key.split('.')[0];
  const order = /^CS-\w{10}$/.test(id) && same(key, await orderKey(env, id))
    ? await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first() : null;
  if (!order) throw new Refuse(404, 'We could not find that order.');
  const tier = TIERS[order.tier];
  const active = order.status === 'paid';
  const object = active ? await env.BUILDS.head(setting(env, 'BUILD_KEY')) : null;
  let build = null;
  if (object) {
    const until = Date.now() + DOWNLOAD_LINK_MS;
    build = { version: buildVersion(object), bytes: object.size, updated_ms: object.uploaded.getTime(),
      url: `${url.origin}/download?o=${id}&e=${until}&s=${await downloadSignature(env, id, until)}` };
  }
  return { id, item: tier.item, tokens: tier.tokens, lifetime: tier.lifetime, status: order.status, total_cents: order.total_cents,
    currency: order.currency.toUpperCase(), created_ms: order.created_ms, code: active ? order.code : '', withdrawn_ms: order.withdrawn_ms, build };
}

const buildVersion = (object) => (object.customMetadata || {}).version || object.key.split('/').pop().replace(/\.\w+$/, '');
const downloadSignature = async (env, id, until) => hex(await hmac(secret(env), `download:${id}:${until}`));

async function download(request, url, env, ctx) {
  const id = url.searchParams.get('o') || '';
  const until = Number(url.searchParams.get('e'));
  const signed = same(url.searchParams.get('s') || '', await downloadSignature(env, id, until));
  if (!signed || !(until > Date.now())) return plain('This download link has expired. Open your order page for a new one.', 403);
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first();
  if (!order || order.status !== 'paid') return plain('This download is no longer active.', 403);
  const key = setting(env, 'BUILD_KEY');
  const ranged = request.headers.has('Range');
  let object;
  try {
    object = request.method === 'HEAD' ? await env.BUILDS.head(key) : await env.BUILDS.get(key, ranged ? { range: request.headers } : {});
  } catch (err) {
    if (ranged) return plain('That part of the file does not exist.', 416);
    throw err;
  }
  if (!object) return plain('A new build is being uploaded. Please try again soon.', 503);
  const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
    ETag: object.httpEtag, 'Content-Disposition': `attachment; filename="${key.split('/').pop().replace(/[^\w.-]/g, '_')}"` };
  let status = 200;
  let length = object.size;
  if (request.method === 'GET' && ranged && object.range) {
    const start = object.range.suffix !== undefined ? Math.max(0, object.size - object.range.suffix) : object.range.offset || 0;
    length = object.range.suffix !== undefined ? object.size - start : object.range.length ?? object.size - start;
    headers['Content-Range'] = `bytes ${start}-${start + length - 1}/${object.size}`;
    status = 206;
  }
  headers['Content-Length'] = String(length);
  if (request.method === 'GET' && !order.downloaded_ms) {
    const now = Date.now();
    const event = await sale('game_downloaded', env, order, now, { build_version: buildVersion(object) });
    ctx.waitUntil(env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO outbox(id, body, tries) SELECT ?, ?, 0 WHERE EXISTS (SELECT 1 FROM orders WHERE id = ? AND downloaded_ms IS NULL)')
        .bind(`download:${id}`, JSON.stringify(event), id),
      env.DB.prepare('UPDATE orders SET downloaded_ms = ? WHERE id = ? AND downloaded_ms IS NULL').bind(now, id),
    ]).then(() => flushOutbox(env)).catch((err) => console.error('download count', err.message)));
  }
  return new Response(request.method === 'HEAD' ? null : object.body, { status, headers });
}

const plain = (text, status) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

// ── Withdrawing ───────────────────────────────────────────────

const line = (value, max) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');

async function withdraw(body, env, ctx) {
  const name = line(body.name, 120);
  const email = line(body.email, 254).toLowerCase();
  let id = line(body.order, 20).toUpperCase().replace(/\s/g, '');
  if (id && !id.startsWith('CS-')) id = `CS-${id}`;
  if (!name || !id || !/^[^@\s]+@[^@\s]+$/.test(email)) {
    throw new Refuse(400, 'Please fill in your name, your order number and the email you paid with.');
  }
  const now = Date.now();
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ? AND email = ?').bind(id, email).first();
  // The answer is the same whether or not an order matched, so this page cannot be used to look orders up.
  const answer = { received_ms: now };
  if (order && order.withdrawn_ms) return { received_ms: order.withdrawn_ms };
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM withdrawals WHERE matched = 0 AND created_ms > ?').bind(now - 3600000).first();
  const statements = [env.DB.prepare('INSERT INTO withdrawals(order_id, name, email, matched, created_ms) VALUES(?,?,?,?,?)')
    .bind(id, name, email, order ? 1 : 0, now)];
  if (order) {
    const event = await sale('withdrawal_requested', env, order, now, {});
    statements.push(
      env.DB.prepare('INSERT OR IGNORE INTO outbox(id, body, tries) VALUES(?,?,0)').bind(`withdraw:${id}`, JSON.stringify(event)),
      env.DB.prepare('UPDATE orders SET withdrawn_ms = ? WHERE id = ? AND withdrawn_ms IS NULL').bind(now, id));
  }
  await env.DB.batch(statements);
  const when = new Date(now).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  const mails = [];
  if (order) {
    mails.push(sendEmail(env, `withdraw-${id}`, order.email, `We received your withdrawal (${id})`, [
      `Hello ${name},`,
      `You withdrew from your purchase on froglet.games. We received it on ${when}.`,
      `Order ${id}: ${TIERS[order.tier].item}.`,
      'We are refunding you in full, the way you paid. Your bank may take a few days to show it. The code and the PC download for this order stop working.',
      `Questions? Reply to this email or write to ${setting(env, 'SUPPORT_EMAIL')}.`,
    ]));
  }
  if (order || recent.n < 20) {         // a flood of made-up requests is kept in the table without filling the inbox
    const subject = order ? `Refund needed: ${id}` : `Withdrawal with no matching order: ${id}`;
    const parts = [
      order ? `A buyer withdrew. Refund this payment in full in Stripe: ${order.payment_intent}` : 'The order number and email do not match an order. Please find the purchase and reply to them.',
      `Order ${id}, ${name}, ${email}, received ${when}.`,
      'EU law gives us 14 days to pay it back. Stripe may refund it for us if we take more than 48 hours to answer.',
    ];
    // Two ways to the team, so a refund does not wait on one of them being broken.
    mails.push(tellSupport(env, email, [subject, ...parts].join('\n\n')),
      sendEmail(env, `withdraw-team-${id}-${now}`, setting(env, 'SUPPORT_EMAIL'), subject, parts));
  }
  ctx.waitUntil(Promise.all([...mails.map((m) => m.catch((err) => console.error('withdrawal message', err.message))), flushOutbox(env)]));
  return answer;
}

// ── Codes: opening the game ───────────────────────────────────

// As typed by a person: any case, spaces or dashes, and the letters that look like digits.
function readCode(value) {
  const c = (typeof value === 'string' ? value : '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^FR[O0]G/, '')
    .replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9A-Z]{16}$/.test(c) ? `FROG-${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8, 12)}-${c.slice(12)}` : '';
}

async function redeem(body, env) {
  const no = (reason, message) => json({ ok: false, reason, message }, 403);
  const player = line(body.player, 100);
  if (!player) throw new Refuse(400, 'The game did not say who is playing.');
  const code = readCode(body.code);
  const order = code ? await env.DB.prepare('SELECT tier, status FROM orders WHERE code = ?').bind(code).first() : null;
  const given = code && !order ? await env.DB.prepare('SELECT kind, off_ms FROM codes WHERE code = ?').bind(code).first() : null;
  if (!order && !given) return no('unknown', 'That code is not right. Check it and try again.');
  if (order ? order.status !== 'paid' : given.off_ms) return no('off', 'This code is no longer active.');
  const kind = order ? 'buyer' : given.kind;
  if (kind !== 'team') {
    // One statement, so two players at the same moment cannot both take the last place.
    await env.DB.prepare('INSERT OR IGNORE INTO players(code, player, first_ms) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM players WHERE code = ?) < ?')
      .bind(code, player, Date.now(), code, PLAYERS_PER_CODE).run();
    const mine = await env.DB.prepare('SELECT 1 AS yes FROM players WHERE code = ? AND player = ?').bind(code, player).first();
    if (!mine) return no('used', 'This code has already been used by other players. Write to support if it is yours.');
  }
  const tier = order ? TIERS[order.tier] : { item: 'Game access', tokens: 0, lifetime: false };
  return json({ ok: true, kind, item: tier.item, tokens: tier.tokens, lifetime: tier.lifetime });
}

// The team's page. Everything needs ADMIN_KEY.
async function codes(body, env, ctx, url, request) {
  const key = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
  const right = setting(env, 'ADMIN_KEY');
  if (right.length < 24 || !same(hex(await hmac(secret(env), key)), hex(await hmac(secret(env), right)))) throw new Refuse(403, 'That key is not right.');
  let made = [];
  if (body.do === 'make') {
    const kind = body.kind === 'team' ? 'team' : 'guest';
    const count = kind === 'team' ? 1 : Math.min(50, Math.max(1, Math.floor(Number(body.count)) || 1));
    made = Array.from({ length: count }, () => codeFrom(crypto.getRandomValues(new Uint8Array(16))));
    const now = Date.now();
    await env.DB.batch(made.map((code) => env.DB.prepare('INSERT INTO codes(code, kind, note, created_ms) VALUES(?,?,?,?)').bind(code, kind, line(body.note, 120), now)));
  } else if (body.do === 'switch') {
    await env.DB.prepare('UPDATE codes SET off_ms = ? WHERE code = ?').bind(body.on === true ? null : Date.now(), readCode(body.code)).run();
  }
  const { results } = await env.DB.prepare('SELECT code, kind, note, created_ms, off_ms, (SELECT COUNT(*) FROM players p WHERE p.code = codes.code) AS players'
    + ' FROM codes ORDER BY created_ms DESC, code LIMIT 500').all();
  return { made, codes: results, players_per_code: PLAYERS_PER_CODE };
}

// ── Emails (Resend) ───────────────────────────────────────────

const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Paragraphs, or [label, address] pairs for links. `once` makes Resend drop a repeat of the same email.
async function sendEmail(env, once, to, subject, parts) {
  const text = parts.map((p) => (Array.isArray(p) ? `${p[0]}: ${p[1]}` : p)).join('\n\n');
  const html = `<div style="font:16px/1.6 system-ui,sans-serif;max-width:560px">${parts.map((p) => (Array.isArray(p)
    ? `<p><a href="${escape(p[1])}">${escape(p[0])}</a></p>` : `<p>${escape(p)}</p>`)).join('')}</div>`;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${setting(env, 'RESEND_API_KEY')}`, 'Content-Type': 'application/json', 'Idempotency-Key': once },
    body: JSON.stringify({ from: setting(env, 'STORE_FROM'), to: [to], reply_to: setting(env, 'SUPPORT_EMAIL'), subject, text, html }),
  });
  if (!r.ok) throw new Error(`email not sent: ${r.status}`);
}

// The Froglet Hub's Support page, through the same door as the website's contact form (froglet-tools,
// atlas/web/server/src/support.js). It takes messages only from the website, so this one says it is from there.
async function tellSupport(env, email, message) {
  const url = setting(env, 'SUPPORT_URL');
  if (!url) return;
  const r = await fetch(url, {
    method: 'POST',
    headers: { Origin: setting(env, 'SITE_URL').replace(/\/+$/, ''), 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, topic: 'support', message, page: '/store/withdraw/' }),
  });
  if (!r.ok) throw new Error(`support message not sent: ${r.status}`);
}

async function sendOrderEmail(id, env) {
  // Whoever sets emailed_ms sends it; a failure clears it so Stripe's next try sends it.
  const claim = await env.DB.prepare('UPDATE orders SET emailed_ms = ? WHERE id = ? AND emailed_ms IS NULL').bind(Date.now(), id).run();
  if (!claim.meta.changes) return;
  try {
    const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first();
    const site = setting(env, 'SITE_URL').replace(/\/+$/, '');
    if (!order.email) throw new Error('Stripe gave no email address');
    await sendEmail(env, `order-${id}`, order.email, `Your Cosmic Shore order ${id}`, [
      `Thank you! You bought: ${TIERS[order.tier].item}.`,
      ['Open your order page to download the PC beta', `${site}/store/order/#k=${await orderKey(env, id)}`],
      `Your code: ${order.code}`,
      'Enter the code when you start the game: it opens the PC beta now, and your episodes as they launch. Keep it private, because it stops working after a few people use it.',
      'You bought a licence to use this content in Cosmic Shore, not ownership of it. Until the first episode opens you can have a full refund, no reason needed.',
      ['Store terms', `${site}/store/terms/`],
      ['Withdraw from contract here', `${site}/store/withdraw/`],
      `Your receipt comes separately from Stripe. Questions? Reply to this email or write to ${setting(env, 'SUPPORT_EMAIL')}.`,
    ]);
  } catch (err) {
    await env.DB.prepare('UPDATE orders SET emailed_ms = NULL WHERE id = ?').bind(id).run();
    throw err;
  }
}

// ── Sales, to Froglet Analytics ───────────────────────────────

// One sales event, signed over the fields that are counted. The server checks the same line (analytics_sales.py).
async function sale(name, env, order, at, props, visit = '') {
  const ref = await orderRef(env, order.id);
  const livemode = order.livemode === true || order.livemode === 1;
  const site = new URL(setting(env, 'SITE_URL'));
  const properties = {
    distinct_id: `o${ref.slice(1)}`, session_id: visit, order_ref: ref, tier: order.tier, livemode, ...props,
    platform: 'web', build_kind: livemode ? 'release' : 'development', host: site.hostname, schema_version: 1, timestamp_utc_ms: at,
  };
  const signed = [name, ref, order.tier, properties.cents ?? '', properties.currency ?? '', livemode ? 'live' : 'test', visit, at].join('|');
  properties.sig = hex(await hmac(setting(env, 'ANALYTICS_SIGNING_SECRET'), signed));
  return { event: name, timestamp: new Date(at).toISOString(), properties };
}

// Send what is waiting. A sale is never lost to the analytics server being down: it waits here for the next request.
async function flushOutbox(env) {
  try {
    const { results } = await env.DB.prepare('SELECT id, body FROM outbox WHERE tries < ? ORDER BY tries, id LIMIT 20').bind(OUTBOX_TRIES).all();
    if (!results.length) return;
    const marks = (sql) => env.DB.batch(results.map((r) => env.DB.prepare(sql).bind(r.id)));
    const sent = await fetch(`${setting(env, 'ANALYTICS_URL').replace(/\/+$/, '')}/batch/`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: `{"api_key":${JSON.stringify(setting(env, 'ANALYTICS_KEY'))},"batch":[${results.map((r) => r.body).join(',')}]}`,
    }).then((r) => r.ok, () => false);
    await marks(sent ? 'DELETE FROM outbox WHERE id = ?' : 'UPDATE outbox SET tries = tries + 1 WHERE id = ?');
  } catch (err) {
    console.error('analytics', err.message);
  }
}
