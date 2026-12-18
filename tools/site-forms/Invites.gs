/**
 * Puts an approved tester into the store's own test, so Approve does the whole job:
 *
 *   iPhone & iPad  App Store Connect API: the tester is added to a TestFlight beta group, and Apple emails
 *                  them the TestFlight invitation (needs an API key: ASC_* below).
 *   Android        Google Play's closed test lists a Google Group as its testers (the Play API cannot add a
 *                  person, only a group). The tester is added to that group through the Cloud Identity
 *                  Groups API, then opens the Play opt-in link from the confirmation email.
 *   Windows        No store API: the confirmation email carries INSTRUCTIONS_WINDOWS (e.g. a Steam playtest link).
 *
 * A platform whose properties are not set is skipped: the tester still gets the confirmation email with that
 * platform's INSTRUCTIONS_*, as before. Setup: README.md, "Store invites".
 *
 * Script Properties:
 *   ASC_ISSUER_ID        App Store Connect > Users and Access > Integrations > App Store Connect API: Issuer ID.
 *   ASC_KEY_ID           the key's Key ID.
 *   ASC_PRIVATE_KEY      the whole .p8 file, BEGIN and END lines included.
 *   ASC_BETA_GROUP_ID    the external TestFlight group's id (the menu's "Check store invite setup" lists them).
 *   PLAY_TESTER_GROUP    the Google Group's email, e.g. cosmicshore-testers@froglet.studio.
 *   PLAY_PACKAGE         the Android package (default com.FrogletGames.CosmicShore), for the opt-in link.
 */

var ASC_API = 'https://api.appstoreconnect.apple.com';
var CLOUD_IDENTITY = 'https://cloudidentity.googleapis.com/v1';
var DEFAULT_PACKAGE = 'com.FrogletGames.CosmicShore';

/**
 * Adds the tester in the platform's store. Returns { done: true, note } when they were added,
 * { skipped: true, note } when the platform has no store invite set up, and throws when the store said no.
 */
function storeInvite_(email, platform) {
  if (platform === 'ios') {
    if (!ascConfigured_()) return { skipped: true, note: 'TestFlight not set up' };
    return ascInvite_(email);
  }
  if (platform === 'android') {
    if (!prop_('PLAY_TESTER_GROUP')) return { skipped: true, note: 'Play tester group not set up' };
    return groupAdd_(email);
  }
  return { skipped: true, note: 'no store API for ' + platform };
}

/** The line the confirmation email adds before INSTRUCTIONS_*, once the store invite went through. */
function inviteSteps_(platform) {
  if (platform === 'ios') {
    return 'Apple is sending you a TestFlight invitation to this address now (from TestFlight, ' +
           'no-reply@email.apple.com). On your iPhone or iPad: install TestFlight from the App Store, open the ' +
           'invitation and tap View in TestFlight, then Install.';
  }
  if (platform === 'android') {
    var link = 'https://play.google.com/apps/testing/' + prop_('PLAY_PACKAGE', DEFAULT_PACKAGE);
    return 'You are on the Android test list. On your phone, signed in to Google Play with this address, open ' +
           link + ' and tap Become a tester. Then install Cosmic Shore from Google Play (it can take a few ' +
           'minutes to appear).';
  }
  return '';
}

// ---------------------------------------------------------------- TestFlight (App Store Connect API)

function ascConfigured_() {
  return !!(prop_('ASC_ISSUER_ID') && prop_('ASC_KEY_ID') && prop_('ASC_PRIVATE_KEY') && prop_('ASC_BETA_GROUP_ID'));
}

function ascInvite_(email) {
  var group = prop_('ASC_BETA_GROUP_ID');
  var created = asc_('post', '/v1/betaTesters', {
    data: {
      type: 'betaTesters',
      attributes: { email: email },
      relationships: { betaGroups: { data: [{ type: 'betaGroups', id: group }] } }
    }
  }, [409]);
  if (created.code !== 409) return { done: true, note: 'TestFlight invite sent' };

  // Already a tester (another group, or an earlier request): put them in this group and send the invitation again.
  var found = asc_('get', '/v1/betaTesters?limit=1&filter[email]=' + encodeURIComponent(email));
  var tester = found.body.data && found.body.data[0];
  if (!tester) throw new Error('TestFlight says ' + email + ' exists but will not list them: ' + created.text);
  asc_('post', '/v1/betaGroups/' + group + '/relationships/betaTesters', { data: [{ type: 'betaTesters', id: tester.id }] });
  var app = asc_('get', '/v1/betaGroups/' + group + '/app').body.data;
  asc_('post', '/v1/betaTesterInvitations', {
    data: {
      type: 'betaTesterInvitations',
      relationships: {
        app: { data: { type: 'apps', id: app.id } },
        betaTester: { data: { type: 'betaTesters', id: tester.id } }
      }
    }
  }, [409]);                                                   // 409: already accepted, nothing to resend
  return { done: true, note: 'TestFlight: existing tester added to the group' };
}

/** One App Store Connect API call. Throws on any status outside 2xx and `allow`. */
function asc_(method, path, payload, allow) {
  var res = UrlFetchApp.fetch(ASC_API + path, {
    method: method,
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + ascToken_() },
    payload: payload ? JSON.stringify(payload) : undefined,
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  var text = res.getContentText();
  if ((code < 200 || code >= 300) && (allow || []).indexOf(code) < 0) {
    throw new Error('App Store Connect ' + method.toUpperCase() + ' ' + path.split('?')[0] + ' -> ' + code + ': ' + apiError_(text));
  }
  var body = {};
  try { body = text ? JSON.parse(text) : {}; } catch (e) { /* 204 or not JSON */ }
  return { code: code, body: body, text: text };
}

function apiError_(text) {
  try {
    var j = JSON.parse(text);
    if (j.errors && j.errors[0]) return j.errors[0].title + (j.errors[0].detail ? ' - ' + j.errors[0].detail : '');
    if (j.error && j.error.message) return j.error.message;
  } catch (e) { /* not JSON */ }
  return String(text).slice(0, 300);
}

/** A signed App Store Connect token (ES256 JWT), reused for 15 of its 20 minutes. */
function ascToken_() {
  var cache = CacheService.getScriptCache();
  var cached = cache.get('asc:token');
  if (cached) return cached;
  var now = Math.floor(Date.now() / 1000);
  var token = es256Jwt_(
    { alg: 'ES256', kid: prop_('ASC_KEY_ID'), typ: 'JWT' },
    { iss: prop_('ASC_ISSUER_ID'), iat: now, exp: now + 1200, aud: 'appstoreconnect-v1' },
    p8PrivateKey_(prop_('ASC_PRIVATE_KEY')));
  cache.put('asc:token', token, 900);
  return token;
}

// ---------------------------------------------------------------- Google Play (a Google Group)

function groupAdd_(email) {
  var res = cloudIdentity_('post', '/' + groupName_() + '/memberships', {
    preferredMemberKey: { id: email },
    roles: [{ name: 'MEMBER' }]
  }, [409]);
  return { done: true, note: res.code === 409 ? 'already in the Play tester group' : 'added to the Play tester group' };
}

/** The Cloud Identity name of PLAY_TESTER_GROUP ("groups/abc123"), looked up once and kept. */
function groupName_() {
  var email = prop_('PLAY_TESTER_GROUP').trim().toLowerCase();
  var props = PropertiesService.getScriptProperties();
  var kept = props.getProperty('PLAY_TESTER_GROUP_NAME');
  if (kept && kept.indexOf(email + '=') === 0) return kept.slice(email.length + 1);
  var name = cloudIdentity_('get', '/groups:lookup?groupKey.id=' + encodeURIComponent(email)).body.name;
  if (!name) throw new Error('Google Groups could not find ' + email);
  props.setProperty('PLAY_TESTER_GROUP_NAME', email + '=' + name);
  return name;
}

function cloudIdentity_(method, path, payload, allow) {
  var res = UrlFetchApp.fetch(CLOUD_IDENTITY + path, {
    method: method,
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: payload ? JSON.stringify(payload) : undefined,
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  var text = res.getContentText();
  if ((code < 200 || code >= 300) && (allow || []).indexOf(code) < 0) {
    throw new Error('Google Groups ' + method.toUpperCase() + ' ' + path.split('?')[0] + ' -> ' + code + ': ' + apiError_(text));
  }
  var body = {};
  try { body = text ? JSON.parse(text) : {}; } catch (e) { /* not JSON */ }
  return { code: code, body: body };
}

// ---------------------------------------------------------------- the menu's setup check

/** Testers > Check store invite setup: proves each configured store answers, without inviting anyone. */
function checkInviteSetup() {
  var lines = [];
  if (!(prop_('ASC_ISSUER_ID') && prop_('ASC_KEY_ID') && prop_('ASC_PRIVATE_KEY'))) {
    lines.push('TestFlight: not set up (ASC_ISSUER_ID, ASC_KEY_ID, ASC_PRIVATE_KEY, ASC_BETA_GROUP_ID).');
  } else {
    try {
      var groups = asc_('get', '/v1/betaGroups?limit=50&fields[betaGroups]=name,isInternalGroup&include=app&fields[apps]=name').body;
      var apps = {};
      (groups.included || []).forEach(function (a) { apps[a.id] = a.attributes && a.attributes.name; });
      lines.push('TestFlight: the API key works. Beta groups:');
      (groups.data || []).forEach(function (g) {
        var app = g.relationships && g.relationships.app && g.relationships.app.data;
        lines.push('  ' + g.id + '  ' + g.attributes.name + (g.attributes.isInternalGroup ? ' (internal)' : ' (external)') +
                   (app && apps[app.id] ? ', ' + apps[app.id] : '') +
                   (g.id === prop_('ASC_BETA_GROUP_ID') ? '   <- ASC_BETA_GROUP_ID' : ''));
      });
      if (!prop_('ASC_BETA_GROUP_ID')) lines.push('  Copy the external group\'s id into ASC_BETA_GROUP_ID.');
    } catch (e) {
      lines.push('TestFlight: ' + e.message);
    }
  }
  if (!prop_('PLAY_TESTER_GROUP')) {
    lines.push('Google Play: not set up (PLAY_TESTER_GROUP).');
  } else {
    try {
      lines.push('Google Play: found ' + prop_('PLAY_TESTER_GROUP') + ' (' + groupName_() + ').');
    } catch (e) {
      lines.push('Google Play: ' + e.message);
    }
  }
  SpreadsheetApp.getUi().alert(lines.join('\n'));
}

// ---------------------------------------------------------------- ES256 (ECDSA P-256 with SHA-256)
// Apps Script signs only RSA and HMAC, and App Store Connect accepts only ES256, so the signature is
// computed here: P-256 with a deterministic nonce (RFC 6979), checked against Node's crypto by test.js.

var P256_ = {
  p: BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff'),
  n: BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'),
  gx: BigInt('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'),
  gy: BigInt('0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5')
};

function es256Jwt_(header, payload, d) {
  var input = b64url_(utf8_(JSON.stringify(header))) + '.' + b64url_(utf8_(JSON.stringify(payload)));
  return input + '.' + b64url_(es256Sign_(utf8_(input), d));
}

/** The private scalar of an App Store Connect .p8 key (PKCS#8 wrapping an EC private key). */
function p8PrivateKey_(pem) {
  var b64 = String(pem).replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/[^A-Za-z0-9+/=]/g, '');
  var der = Utilities.base64Decode(b64).map(function (b) { return b & 255; });
  // ECPrivateKey ::= SEQUENCE { version INTEGER 1, privateKey OCTET STRING (32 bytes), ... }
  for (var i = 0; i + 37 <= der.length; i++) {
    if (der[i] === 2 && der[i + 1] === 1 && der[i + 2] === 1 && der[i + 3] === 4 && der[i + 4] === 32) {
      return bytesToInt_(der.slice(i + 5, i + 37));
    }
  }
  throw new Error('ASC_PRIVATE_KEY is not an App Store Connect .p8 key.');
}

/** r || s, 64 bytes. */
function es256Sign_(msg, d) {
  var n = P256_.n;
  var h = sha256_(msg);
  var z = bytesToInt_(h);
  var x = intToBytes_(d);
  var h1 = intToBytes_(z % n);
  var V = fill_(32, 1), K = fill_(32, 0);
  K = hmac_(K, V.concat([0], x, h1)); V = hmac_(K, V);
  K = hmac_(K, V.concat([1], x, h1)); V = hmac_(K, V);
  for (;;) {
    V = hmac_(K, V);
    var k = bytesToInt_(V);
    if (k > BigInt(0) && k < n) {
      var r = ecMul_(k)[0] % n;
      var s = mod_(modInv_(k, n) * (z + r * d), n);
      if (r !== BigInt(0) && s !== BigInt(0)) return intToBytes_(r).concat(intToBytes_(s));
    }
    K = hmac_(K, V.concat([0])); V = hmac_(K, V);
  }
}

function mod_(a, m) { var r = a % m; return r < BigInt(0) ? r + m : r; }

function modInv_(a, m) {
  var t = BigInt(0), nt = BigInt(1), r = m, nr = mod_(a, m);
  while (nr !== BigInt(0)) {
    var q = r / nr, tmp;
    tmp = t - q * nt; t = nt; nt = tmp;
    tmp = r - q * nr; r = nr; nr = tmp;
  }
  return mod_(t, m);
}

/** Affine point addition on P-256 (a = -3); null is the point at infinity. */
function ecAdd_(P, Q) {
  var p = P256_.p;
  if (!P) return Q;
  if (!Q) return P;
  var l;
  if (P[0] === Q[0]) {
    if (mod_(P[1] + Q[1], p) === BigInt(0)) return null;
    l = mod_((BigInt(3) * P[0] * P[0] - BigInt(3)) * modInv_(BigInt(2) * P[1], p), p);
  } else {
    l = mod_((Q[1] - P[1]) * modInv_(Q[0] - P[0], p), p);
  }
  var x = mod_(l * l - P[0] - Q[0], p);
  return [x, mod_(l * (P[0] - x) - P[1], p)];
}

function ecMul_(k) {
  var R = null, A = [P256_.gx, P256_.gy];
  while (k > BigInt(0)) {
    if (k & BigInt(1)) R = ecAdd_(R, A);
    A = ecAdd_(A, A);
    k >>= BigInt(1);
  }
  return R;
}

function bytesToInt_(bytes) {
  var hex = bytes.map(function (b) { return ((b & 255) + 256).toString(16).slice(1); }).join('');
  return BigInt('0x' + (hex || '0'));
}

function intToBytes_(v) {
  var hex = v.toString(16);
  while (hex.length < 64) hex = '0' + hex;
  var out = [];
  for (var i = 0; i < 64; i += 2) out.push(parseInt(hex.substr(i, 2), 16));
  return out;
}

function fill_(len, v) { var a = []; for (var i = 0; i < len; i++) a.push(v); return a; }

// Apps Script's Utilities take and give signed Java bytes; everything above works in 0..255.
function signed_(bytes) { return bytes.map(function (b) { return b > 127 ? b - 256 : b; }); }
function unsigned_(bytes) { return bytes.map(function (b) { return b & 255; }); }
function utf8_(s) { return unsigned_(Utilities.newBlob(s).getBytes()); }
function sha256_(bytes) { return unsigned_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, signed_(bytes))); }
function hmac_(key, data) { return unsigned_(Utilities.computeHmacSha256Signature(signed_(data), signed_(key))); }
function b64url_(bytes) { return Utilities.base64EncodeWebSafe(signed_(bytes)).replace(/=+$/, ''); }
