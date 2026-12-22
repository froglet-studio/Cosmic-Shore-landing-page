// Every route of the store Worker against an in-memory D1 and R2, with Stripe, Resend and Froglet Analytics played here.
//   node --test tools/store/worker.test.js
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.js';

const SITE = 'https://www.froglet.games';
const API = 'https://store.example';
const SESSION = 'cs_test_a1b2c3d4e5f6g7';
let env, db, stripeState, mails, sales, helped, down, waiting;

function d1(sqlite) {
  const statement = (sql, args = []) => ({
    bind: (...a) => statement(sql, a),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: sqlite.prepare(sql).run(...args).changes } }),
    now: () => sqlite.prepare(sql).run(...args),
  });
  return { prepare: (sql) => statement(sql),
    batch: async (list) => {
      sqlite.exec('BEGIN');
      try { list.forEach((s) => s.now()); sqlite.exec('COMMIT'); } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    } };
}

const FILE = 'the whole game';
const r2 = {
  about: { key: 'CosmicShore-Windows-0.9.1.zip', size: FILE.length, uploaded: new Date(1.79e12), httpEtag: '"e"', customMetadata: { version: '0.9.1' } },
  async head() { return this.about; },
  async get(key, options) {
    if (!options.range) return { ...this.about, body: FILE };
    const [, a, b] = /bytes=(\d+)-(\d*)/.exec(options.range.get('Range'));
    const offset = Number(a), length = (b ? Number(b) + 1 : FILE.length) - offset;
    return { ...this.about, range: { offset, length }, body: FILE.slice(offset, offset + length) };
  },
};

const paid = (over = {}) => ({ id: SESSION, created: 1797900000, livemode: true, payment_status: 'paid', payment_intent: 'pi_1',
  amount_subtotal: 250, amount_total: 268, currency: 'usd', metadata: { tier: 'one', terms: 'v1' },
  customer_details: { email: 'Buyer@Example.com', address: { country: 'US' } }, ...over });

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  mails = []; sales = []; helped = []; down = {}; waiting = [];
  stripeState = { price: { active: true, unit_amount: 250, currency: 'usd' }, session: paid(), created: null };
  env = { DB: d1(db), BUILDS: r2, STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec', PRICE_ONE: 'price_1', PRICE_TWELVE: 'price_12',
    PRICE_LIFETIME: 'price_l', ORDER_SECRET: 'order-secret', ADMIN_KEY: 'a'.repeat(32), SITE_URL: SITE, ALLOWED_ORIGIN: `${SITE},https://*.preview.pages.dev`,
    RESEND_API_KEY: 're', STORE_FROM: 'orders@froglet.games', SUPPORT_EMAIL: 'support@froglet.games', SUPPORT_URL: 'https://support.example/send', BUILD_KEY: r2.about.key,
    ANALYTICS_URL: 'https://analytics.example', ANALYTICS_KEY: 'pub', ANALYTICS_SIGNING_SECRET: 'sign', SALES_OPEN: 'yes' };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (down[u.hostname]) return new Response('{}', { status: 503 });
    if (u.hostname === 'api.resend.com') { mails.push(JSON.parse(init.body)); return Response.json({}); }
    if (u.hostname === 'support.example') { helped.push({ origin: init.headers.Origin, ...JSON.parse(init.body) }); return Response.json({ ok: true }); }
    if (u.hostname === 'analytics.example') { sales.push(...JSON.parse(init.body).batch); return Response.json({}); }
    if (u.pathname.startsWith('/v1/prices/')) return Response.json(stripeState.price);
    if (u.pathname === '/v1/checkout/sessions') {
      stripeState.created = new URLSearchParams(init.body);
      return Response.json({ id: SESSION, url: 'https://checkout.stripe.com/x' });
    }
    if (u.pathname === `/v1/checkout/sessions/${SESSION}`) return Response.json(stripeState.session);
    return Response.json({ error: { code: 'resource_missing' } }, { status: 404 });
  };
});

async function send(path, init = {}) {
  const r = await worker.fetch(new Request(API + path, init), env, { waitUntil: (p) => waiting.push(p) });
  while (waiting.length) await waiting.shift();
  return r;
}
const post = (path, body, origin = SITE) => send(path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const buy = (over = {}) => post('/checkout', { tier: 'one', cents: 250, licence: true, terms: 'v1', visit: 's_0123456789abcdef_x', ...over });
function hook(type, object, { secret = 'whsec', at = Math.floor(Date.now() / 1000) } = {}) {
  const body = JSON.stringify({ type, created: 1797903600, data: { object } });
  const sig = createHmac('sha256', secret).update(`${at}.${body}`).digest('hex');
  return send('/stripe/webhook', { method: 'POST', headers: { 'Stripe-Signature': `t=${at},v1=${sig}` }, body });
}
const orders = () => db.prepare('SELECT * FROM orders').all();
async function key() {
  const r = await send(`/return?session_id=${SESSION}`);
  return new URL(r.headers.get('Location')).hash.slice(3);
}
const order = async (k) => (await post('/order', { key: k })).json();

test('checkout opens a managed payment at the price the page showed', async () => {
  const r = await buy();
  assert.equal(r.status, 200);
  assert.equal((await r.json()).url, 'https://checkout.stripe.com/x');
  const sent = stripeState.created;
  assert.equal(sent.get('managed_payments[enabled]'), 'true');
  assert.equal(sent.get('line_items[0][price]'), 'price_1');
  assert.equal(sent.get('metadata[terms]'), 'v1');
  assert.ok(![...sent.keys()].some((k) => /automatic_tax|payment_method|invoice|shipping|visit/.test(k)));
});

test('checkout refuses a stale price, missing ticks, an unknown tier, closed sales and other sites', async () => {
  assert.equal((await buy({ cents: 1 })).status, 409);
  assert.equal((await buy({ licence: false })).status, 400);
  assert.equal((await buy({ terms: '' })).status, 400);
  assert.equal((await buy({ tier: 'constructor' })).status, 400);
  assert.equal((await post('/checkout', {}, 'https://evil.example')).status, 403);
  assert.equal((await post('/checkout', {}, 'https://evilpreview.pages.dev')).status, 403);
  assert.equal((await post('/order', { key: 'x' }, 'https://a.preview.pages.dev')).status, 404);
  env.SALES_OPEN = 'no';
  assert.equal((await buy()).status, 403);
  assert.equal(stripeState.created, null);
});

test('the return page and the webhook make one order, one email and one sale', async () => {
  await buy();
  const k = await key();
  assert.equal((await hook('checkout.session.completed', paid())).status, 200);
  assert.equal(await key(), k);
  assert.equal(orders().length, 1);
  assert.equal(orders()[0].email, 'buyer@example.com');
  assert.equal(mails.length, 1);
  assert.ok(mails[0].text.includes(`${SITE}/store/order/#k=${k}`));
  assert.ok(mails[0].text.includes(orders()[0].code));
  assert.equal(sales.length, 1);
  assert.equal(sales[0].event, 'purchase_completed');
  assert.equal(sales[0].properties.session_id, 's_0123456789abcdef_x');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM visits').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox').get().n, 0);
});

test('a sale is signed, and carries no email or order number', async () => {
  await key();
  const { event, properties: p } = sales[0];
  const line = [event, p.order_ref, 'one', 250, 'usd', 'live', '', p.timestamp_utc_ms].join('|');
  assert.equal(p.sig, createHmac('sha256', 'sign').update(line).digest('hex'));
  assert.equal(p.build_kind, 'release');
  assert.ok(!/buyer@|example\.com|CS-|FROG-/i.test(JSON.stringify(sales)));
});

test('an unpaid or unrelated session gives nothing', async () => {
  stripeState.session = paid({ payment_status: 'unpaid' });
  assert.ok((await send(`/return?session_id=${SESSION}`)).headers.get('Location').endsWith('#pending'));
  await hook('checkout.session.completed', paid({ payment_status: 'unpaid' }));
  await hook('checkout.session.completed', paid({ metadata: {} }));
  assert.equal((await send('/return?session_id=cs_test_unknownunknown')).headers.get('Location'), `${SITE}/store/order/`);
  assert.equal(orders().length, 0);
  await hook('checkout.session.async_payment_succeeded', paid());
  assert.equal(orders().length, 1);
});

test('the webhook refuses a wrong or old signature', async () => {
  assert.equal((await hook('checkout.session.completed', paid(), { secret: 'no' })).status, 400);
  assert.equal((await hook('checkout.session.completed', paid(), { at: 1700000000 })).status, 400);
  assert.equal((await send('/stripe/webhook', { method: 'POST', body: '{}' })).status, 400);
  assert.equal(orders().length, 0);
});

test('a failed email answers 500, and Stripe\'s next try sends it', async () => {
  down['api.resend.com'] = true;
  assert.equal((await hook('checkout.session.completed', paid())).status, 500);
  down = {};
  assert.equal((await hook('checkout.session.completed', paid())).status, 200);
  assert.equal(mails.length, 1);
  assert.equal(orders().length, 1);
});

test('a sale waits while the analytics server is down', async () => {
  down['analytics.example'] = true;
  const k = await key();
  assert.equal(sales.length, 0);
  down = {};
  await hook('charge.refunded', { payment_intent: 'pi_other', refunded: true });
  assert.deepEqual(sales.map((s) => s.event), ['purchase_completed']);
  assert.ok(k);
});

test('the order page needs the exact key', async () => {
  const k = await key();
  const o = await order(k);
  assert.equal(o.item, '1 Episode Token');
  assert.equal(o.total_cents, 268);
  assert.match(o.code, /^FROG(-[0-9A-HJKMNP-TV-Z]{4}){4}$/);
  assert.equal(o.build.version, '0.9.1');
  assert.ok(!('email' in o) && !('payment_intent' in o));
  const wrong = k.slice(0, -1) + (k.endsWith('0') ? '1' : '0');
  assert.equal((await post('/order', { key: wrong })).status, 404);
  assert.equal((await post('/order', { key: 5 })).status, 404);
});

test('the download is signed, resumes, and is counted once', async () => {
  const link = (await order(await key())).build.url.slice(API.length);
  const whole = await send(link);
  assert.equal(whole.status, 200);
  assert.equal(await whole.text(), FILE);
  const part = await send(link, { headers: { Range: 'bytes=4-8' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('Content-Range'), `bytes 4-8/${FILE.length}`);
  assert.equal(await part.text(), 'whole');
  assert.equal((await send(link.replace(/e=\d+/, 'e=9999999999999'))).status, 403);
  assert.equal(sales.filter((s) => s.event === 'game_downloaded').length, 1);
});

test('a full refund turns the code and download off; a partial one does not', async () => {
  const k = await key();
  const link = (await order(k)).build.url.slice(API.length);
  await hook('charge.refunded', { payment_intent: 'pi_1', refunded: false, amount_refunded: 100 });
  assert.equal((await order(k)).status, 'paid');
  await hook('charge.refunded', { payment_intent: 'pi_1', refunded: true });
  await hook('charge.refunded', { payment_intent: 'pi_1', refunded: true });
  const o = await order(k);
  assert.deepEqual([o.status, o.code, o.build], ['refunded', '', null]);
  assert.equal((await send(link)).status, 403);
  await hook('checkout.session.completed', paid());             // a late repeat does not bring it back
  assert.equal((await order(k)).status, 'refunded');
  assert.equal(sales.filter((s) => s.event === 'purchase_refunded').length, 1);
});

test('a dispute pauses the order until it is decided', async () => {
  const k = await key();
  await hook('charge.dispute.created', { payment_intent: 'pi_1' });
  assert.equal((await order(k)).status, 'disputed');
  await hook('charge.dispute.closed', { payment_intent: 'pi_1', status: 'won' });
  assert.equal((await order(k)).status, 'paid');
  await hook('charge.dispute.created', { payment_intent: 'pi_1' });
  await hook('charge.dispute.closed', { payment_intent: 'pi_1', status: 'lost' });
  assert.equal((await order(k)).status, 'refunded');
  assert.equal(sales.at(-1).properties.reason, 'dispute');
});

test('a withdrawal is recorded, confirmed to the buyer and sent to the team, once', async () => {
  const k = await key();
  const id = k.split('.')[0];
  mails.length = 0;
  const first = await (await post('/withdraw', { name: 'A\r\nBcc: x', order: id.toLowerCase(), email: 'buyer@example.com' })).json();
  assert.ok(first.received_ms);
  assert.deepEqual(mails.map((m) => m.to[0]).sort(), ['buyer@example.com', 'support@froglet.games']);
  assert.ok(mails.some((m) => m.text.includes('pi_1')));
  await post('/withdraw', { name: 'A', order: id, email: 'buyer@example.com' });
  assert.equal(mails.length, 2);
  assert.ok((await order(k)).withdrawn_ms);
  assert.equal(sales.filter((s) => s.event === 'withdrawal_requested').length, 1);
});

test('a withdrawal that matches nothing says the same, and never writes to the address given', async () => {
  const id = (await key()).split('.')[0];
  mails.length = 0;
  const r = await post('/withdraw', { name: 'A', order: id, email: 'someone@else.com' });
  assert.deepEqual(Object.keys(await r.json()), ['received_ms']);
  assert.deepEqual(mails.map((m) => m.to[0]), ['support@froglet.games']);
  assert.equal((await post('/withdraw', { name: '', order: id, email: 'a@b.c' })).status, 400);
});

test('check names what is missing and shows no value', async () => {
  const text = await (await send('/check')).text();
  assert.equal(JSON.parse(text).ready, true);
  assert.ok(!text.includes('whsec') && !text.includes('sk_live'));
  env.BUILD_KEY = '';
  assert.equal((await (await send('/check')).json()).ready, false);
});

const redeem = async (code, player = 'p1') => (await send('/redeem', { method: 'POST', body: JSON.stringify({ code, player }) })).json();
const admin = (body, k = 'a'.repeat(32)) => send('/codes', { method: 'POST', headers: { Origin: SITE, Authorization: `Bearer ${k}` }, body: JSON.stringify(body) });

test('a bought code opens the game as typed, for three players, until it is refunded', async () => {
  await key();
  const { code } = orders()[0];
  assert.deepEqual(await redeem(code), { ok: true, kind: 'buyer', item: '1 Episode Token', tokens: 1, lifetime: false });
  const typed = code.toLowerCase().replace(/-/g, ' ').replace('frog', 'fr0g').replace(/1/g, 'l').replace(/0(?!g)/g, 'o');
  assert.equal((await redeem(typed)).ok, true);
  assert.equal((await redeem(code, 'p2')).ok, true);
  assert.equal((await redeem(code, 'p3')).ok, true);
  assert.equal((await redeem(code, 'p4')).reason, 'used');
  assert.equal((await redeem(code, 'p1')).ok, true);
  await hook('charge.refunded', { payment_intent: 'pi_1', refunded: true });
  assert.equal((await redeem(code)).reason, 'off');
  assert.equal((await redeem('FROG-0000-0000-0000-0000')).reason, 'unknown');
  assert.equal((await redeem('')).reason, 'unknown');
});

test('the team makes guest and team codes and switches them off', async () => {
  const { made } = await (await admin({ do: 'make', kind: 'guest', count: 3, note: 'Testers' })).json();
  assert.equal(new Set(made).size, 3);
  assert.equal((await redeem(made[0])).kind, 'guest');
  const team = (await (await admin({ do: 'make', kind: 'team' })).json()).made[0];
  for (const p of ['a', 'b', 'c', 'd', 'e']) assert.equal((await redeem(team, p)).kind, 'team');
  await admin({ do: 'switch', code: team, on: false });
  assert.equal((await redeem(team)).reason, 'off');
  const list = (await (await admin({ do: 'switch', code: team, on: true })).json()).codes;
  assert.equal(list.length, 4);
  assert.equal(list.find((c) => c.code === made[0]).players, 1);
  assert.equal((await redeem(team)).ok, true);
});

test('codes cannot be made without the key', async () => {
  assert.equal((await admin({ do: 'make' }, 'wrong')).status, 403);
  assert.equal((await admin({ do: 'make' }, '')).status, 403);
  env.ADMIN_KEY = '';
  assert.equal((await admin({ do: 'make' }, '')).status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM codes').get().n, 0);
});

test('a refund request reaches the team by either way when the other is down', async () => {
  const k = await key();
  const { id } = orders()[0];
  await post('/withdraw', { name: 'A', order: 'CS-0000000000', email: 'x@example.com' });
  assert.equal(helped.length, 1);
  down['api.resend.com'] = true;
  await post('/withdraw', { name: 'A', order: id, email: 'buyer@example.com' });
  assert.equal(helped.length, 2);
  assert.equal(helped[1].origin, SITE);
  assert.equal(helped[1].email, 'buyer@example.com');
  assert.match(helped[1].message, /Refund needed[\s\S]*pi_1/);
  assert.ok((await order(k)).withdrawn_ms);
});

test('a refund request is still emailed when the support page is down', async () => {
  await key();
  down['support.example'] = true;
  const r = await post('/withdraw', { name: 'A', order: orders()[0].id, email: 'buyer@example.com' });
  assert.equal(r.status, 200);
  assert.ok(mails.some((m) => /Refund needed/.test(m.subject)));
});
