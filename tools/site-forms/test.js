// Runs Code.gs and Invites.gs in Node with stand-ins for the Apps Script services: the ES256 token is
// checked against Node's own crypto, and the sign-up, approve, auto-approve and store-failure paths are
// driven end to end against fake App Store Connect and Google Groups answers.
//   node tools/site-forms/test.js
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const toSigned = (buf) => Array.from(buf).map((b) => (b > 127 ? b - 256 : b));
const toBuf = (arr) => Buffer.from(arr.map((b) => b & 255));

function world(props) {
  const mail = [];
  const fetches = [];
  const cache = {};
  let routes = [];
  const rows = [];
  const sheet = {
    getName: () => 'Requests',
    getLastRow: () => rows.length,
    getLastColumn: () => rows.reduce((m, r) => Math.max(m, r.length), 0),
    appendRow: (r) => rows.push(r.slice()),
    setFrozenRows() {},
    getRange(row, col, nr = 1, nc = 1) {
      return {
        setFontWeight() { return this; },
        setValues(v) { v.forEach((r, i) => r.forEach((x, j) => { (rows[row - 1 + i] ||= [])[col - 1 + j] = x; })); return this; },
        setValue(v) { (rows[row - 1] ||= [])[col - 1] = v; return this; },
        getValue: () => (rows[row - 1] || [])[col - 1],
        getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => (rows[row - 1 + i] || [])[col - 1 + j] ?? ''))
      };
    }
  };
  const ctx = {
    console,
    BigInt,
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      newBlob: (s) => ({ getBytes: () => toSigned(Buffer.from(s, 'utf8')) }),
      computeDigest: (alg, bytes) => toSigned(crypto.createHash('sha256').update(toBuf(bytes)).digest()),
      computeHmacSha256Signature: (value, key) =>
        toSigned(crypto.createHmac('sha256', typeof key === 'string' ? key : toBuf(key))
          .update(typeof value === 'string' ? value : toBuf(value)).digest()),
      base64EncodeWebSafe: (v) => (typeof v === 'string' ? Buffer.from(v) : toBuf(v)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
      base64Decode: (s) => toSigned(Buffer.from(s, 'base64')),
      getUuid: () => crypto.randomUUID()
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }) },
    CacheService: { getScriptCache: () => ({ get: (k) => cache[k] ?? null, put: (k, v) => { cache[k] = v; } }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({ getSheetByName: () => sheet, insertSheet: () => sheet, getUrl: () => 'https://sheet' })
    },
    MailApp: { sendEmail: (m) => mail.push(m) },
    ScriptApp: { getService: () => ({ getUrl: () => 'https://script/exec' }), getOAuthToken: () => 'google-token' },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ setMimeType: () => JSON.parse(t) }) },
    HtmlService: { createHtmlOutput: (h) => ({ setTitle: (t) => ({ title: t, html: h }) }) },
    UrlFetchApp: {
      fetch(url, opt) {
        fetches.push({ url, method: opt.method, body: opt.payload ? JSON.parse(opt.payload) : null, auth: opt.headers.Authorization });
        const r = routes.find((x) => x.method === opt.method && x.match.test(url));
        if (!r) throw new Error('unexpected fetch ' + opt.method + ' ' + url);
        return { getResponseCode: () => r.code, getContentText: () => (r.body == null ? '' : JSON.stringify(r.body)) };
      }
    }
  };
  vm.createContext(ctx);
  for (const f of ['Code.gs', 'Invites.gs']) vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx, { filename: f });
  return { ctx, mail, fetches, rows, route: (method, match, code, body) => routes.push({ method, match, code, body }), reset: () => { routes = []; } };
}

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const p8 = privateKey.export({ type: 'pkcs8', format: 'pem' });
const base = { APPROVE_SECRET: 'secret', NOTIFY_TO: 'team@example.com' };
const asc = { ASC_ISSUER_ID: 'issuer-1', ASC_KEY_ID: 'KEY123', ASC_PRIVATE_KEY: p8, ASC_BETA_GROUP_ID: 'grp-1' };
const post = (w, data) => w.ctx.doPost({ postData: { contents: JSON.stringify(data) }, parameter: {} });
const approve = (w, id) => w.ctx.doPost({ parameter: { action: 'approve', id, sig: w.ctx.sign_('approve', id) } });
const signup = (platform, email = 'pilot@example.com') => ({ platform, email, heard: 'Discord', heard_other: '', website: '' });

let n = 0;
function test(name, fn) { fn(); n++; console.log('ok  ' + name); }

test('ES256 tokens verify with Node crypto, and the key may be pasted with literal \\n', () => {
  for (const pem of [p8, p8.replace(/\n/g, '\\n')]) {
    const w = world({ ...base, ...asc, ASC_PRIVATE_KEY: pem });
    for (let i = 0; i < 20; i++) {
      w.ctx.CacheService.getScriptCache().put('asc:token', '');
      const jwt = w.ctx.es256Jwt_({ alg: 'ES256', kid: 'K', typ: 'JWT' }, { iss: 'x', i }, w.ctx.p8PrivateKey_(pem));
      const [h, p, s] = jwt.split('.');
      assert.strictEqual(Buffer.from(s, 'base64url').length, 64);
      assert(crypto.verify('sha256', Buffer.from(h + '.' + p), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
      assert.deepStrictEqual(JSON.parse(Buffer.from(p, 'base64url')), { iss: 'x', i });
    }
    const claims = JSON.parse(Buffer.from(w.ctx.ascToken_().split('.')[1], 'base64url'));
    assert.strictEqual(claims.aud, 'appstoreconnect-v1');
    assert.strictEqual(claims.exp - claims.iat, 1200);
  }
});

test('manual approve of an iOS request adds them to the TestFlight group, then emails the steps', () => {
  const w = world({ ...base, ...asc });
  assert.deepStrictEqual(post(w, signup('ios')), { ok: true });
  assert.deepStrictEqual(w.mail.map((m) => m.to), ['team@example.com', 'pilot@example.com']);   // team + "we got it"
  assert.match(w.mail[0].htmlBody, /TestFlight group/);
  const id = w.rows[1][7];
  w.route('post', /\/v1\/betaTesters$/, 201, { data: { id: 't1' } });
  const page = approve(w, id);
  assert.strictEqual(page.title, 'Approved');
  const call = w.fetches[0];
  assert.match(call.auth, /^Bearer ey/);
  assert.deepStrictEqual(call.body.data.relationships.betaGroups.data, [{ type: 'betaGroups', id: 'grp-1' }]);
  assert.strictEqual(call.body.data.attributes.email, 'pilot@example.com');
  assert.strictEqual(w.rows[1][5], 'Approved');
  assert.strictEqual(w.rows[1][8], 'TestFlight invite sent');
  assert.match(w.mail[2].body, /TestFlight invitation/);
  assert.strictEqual(approve(w, id).title, 'Already approved');
});

test('an existing TestFlight tester is added to the group and re-invited', () => {
  const w = world({ ...base, ...asc });
  post(w, signup('ios'));
  w.route('post', /\/v1\/betaTesters$/, 409, { errors: [{ title: 'exists' }] });
  w.route('get', /\/v1\/betaTesters\?/, 200, { data: [{ id: 't9' }] });
  w.route('post', /\/v1\/betaGroups\/grp-1\/relationships\/betaTesters$/, 204, null);
  w.route('get', /\/v1\/betaGroups\/grp-1\/app$/, 200, { data: { id: 'app-1' } });
  w.route('post', /\/v1\/betaTesterInvitations$/, 201, {});
  assert.strictEqual(approve(w, w.rows[1][7]).title, 'Approved');
  assert.match(w.fetches[1].url, /filter\[email\]=pilot%40example\.com/);
  assert.deepStrictEqual(w.fetches[4].body.data.relationships.betaTester.data, { type: 'betaTesters', id: 't9' });
});

test('a store failure keeps the row pending, emails the tester nothing more, and Approve works again after', () => {
  const w = world({ ...base, ...asc });
  post(w, signup('ios'));
  const id = w.rows[1][7];
  w.route('post', /\/v1\/betaTesters$/, 403, { errors: [{ title: 'Forbidden', detail: 'role' }] });
  const page = approve(w, id);
  assert.strictEqual(page.title, 'Store invite failed');
  assert.match(page.html, /Forbidden - role/);
  assert.strictEqual(w.rows[1][5], 'Pending');
  assert.match(w.rows[1][8], /^Failed .*403/);
  assert.strictEqual(w.mail.length, 2);
  w.reset();
  w.route('post', /\/v1\/betaTesters$/, 201, { data: { id: 't1' } });
  assert.strictEqual(approve(w, id).title, 'Approved');
});

test('Android auto-approve adds them to the Play Google Group and the site is told they are in', () => {
  const w = world({ ...base, AUTO_APPROVE: 'ios, android', PLAY_TESTER_GROUP: 'Testers@froglet.studio' });
  w.route('get', /groups:lookup\?groupKey\.id=testers%40froglet\.studio$/, 200, { name: 'groups/abc' });
  w.route('post', /\/v1\/groups\/abc\/memberships$/, 200, { done: true });
  assert.deepStrictEqual(post(w, signup('android')), { ok: true, approved: true, platform: 'android' });
  assert.strictEqual(w.fetches[1].auth, 'Bearer google-token');
  assert.deepStrictEqual(w.fetches[1].body, { preferredMemberKey: { id: 'pilot@example.com' }, roles: [{ name: 'MEMBER' }] });
  assert.deepStrictEqual(w.mail.map((m) => m.to), ['pilot@example.com']);                      // only the confirmation
  assert.match(w.mail[0].body, /play\.google\.com\/apps\/testing\/com\.FrogletGames\.CosmicShore/);
  post(w, signup('android', 'two@example.com'));                                                 // group name is kept
  assert.strictEqual(w.fetches.filter((f) => /lookup/.test(f.url)).length, 1);
});

test('auto-approve that fails falls back to the team, and the tester still hears back', () => {
  const w = world({ ...base, AUTO_APPROVE: 'android', PLAY_TESTER_GROUP: 'testers@froglet.studio', PLAY_TESTER_GROUP_NAME: 'testers@froglet.studio=groups/abc' });
  w.route('post', /memberships$/, 403, { error: { message: 'The caller does not have permission' } });
  assert.deepStrictEqual(post(w, signup('android')), { ok: true });
  assert.deepStrictEqual(w.mail.map((m) => m.to), ['team@example.com', 'pilot@example.com']);
  assert.match(w.mail[0].htmlBody, /Auto-approve failed.*does not have permission/);
});

test('a platform with no store set up approves as before, with INSTRUCTIONS_*', () => {
  const w = world({ ...base, INSTRUCTIONS_WINDOWS: 'Join the Steam playtest: https://store.steampowered.com/app/1' });
  post(w, signup('windows'));
  assert.strictEqual(approve(w, w.rows[1][7]).title, 'Approved');
  assert.strictEqual(w.fetches.length, 0);
  assert.match(w.mail[2].body, /Steam playtest/);
  assert.strictEqual(w.rows[1][8], 'no store API for windows');
});

test('ACK_EMAIL off, and a repeat request, send nothing to the tester', () => {
  const w = world({ ...base, ACK_EMAIL: 'off' });
  post(w, signup('windows'));
  post(w, signup('windows'));
  assert.deepStrictEqual(w.mail.map((m) => m.to), ['team@example.com']);
});

test('a sheet made before the Store invite column gets the header', () => {
  const w = world({ ...base });
  w.rows.push(['Received', 'Email', 'Platform', 'Heard about us', 'Details', 'Status', 'Decided', 'Id']);
  post(w, signup('windows'));
  assert.strictEqual(w.rows[0][8], 'Store invite');
});

console.log(n + ' passed');
