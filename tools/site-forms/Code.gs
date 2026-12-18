/**
 * The backend of www.froglet.games's two forms: "Request test access" and the Support contact form.
 * A static site cannot send email; this script, running on Froglet's Google Workspace, does.
 *
 * Bound to a Google Sheet (Extensions > Apps Script) and deployed as a web app. Setup: README.md.
 *
 * Contact form (kind: "contact"):
 *   site form  --POST JSON-->  doPost  -> a row on the "Contact" sheet
 *                                      -> an email to CONTACT_TO, with Reply going to the sender
 *
 * Test sign-ups (kind: "tester", the default):
 *   site form  --POST JSON-->  doPost  -> a row on the "Requests" sheet (Status: Pending)
 *                                      -> "we got your request" to the tester
 *                                      -> an email to NOTIFY_TO with Approve / Decline links
 *   Approve link -> doGet (a confirm page; a link scanner opening it changes nothing)
 *                -> its button POSTs back -> doPost -> decide_:
 *                   the store invite (Invites.gs: TestFlight group, Play tester group), then the
 *                   confirmation email to the tester, row Approved. If the store says no, the row stays
 *                   Pending with the reason in "Store invite", and Approve can be pressed again.
 *   A platform listed in AUTO_APPROVE skips the team: the request is approved as it arrives.
 *
 * The sheet's "Testers" menu approves or declines the selected rows too.
 *
 * Script Properties (Project Settings > Script properties):
 *   APPROVE_SECRET       required. Any long random string; signs the Approve / Decline links.
 *   NOTIFY_TO            who reviews requests (default caleb@froglet.studio,shombith@froglet.studio).
 *   CONTACT_TO           who gets contact-form messages (default: NOTIFY_TO).
 *   REPLY_TO             the reply-to on the tester's confirmation email (default: the first NOTIFY_TO).
 *   AUTO_APPROVE         platforms approved as soon as they ask, e.g. "ios,android" (default: none, the team decides).
 *   ACK_EMAIL            "off" stops the "we got your request" email (default: on).
 *   ASC_* / PLAY_*       the store invites: Invites.gs.
 *   INSTRUCTIONS_WINDOWS / INSTRUCTIONS_IOS / INSTRUCTIONS_ANDROID
 *                        what the approved tester is told for that platform (a link, a code, steps).
 *                        Plain text; blank lines become paragraphs. Empty: a "we'll send it shortly" line.
 */

var SHEET = 'Requests';
var HEADERS = ['Received', 'Email', 'Platform', 'Heard about us', 'Details', 'Status', 'Decided', 'Id', 'Store invite'];
var COL = { received: 1, email: 2, platform: 3, heard: 4, details: 5, status: 6, decided: 7, id: 8, invite: 9 };
var PLATFORMS = { windows: 'Windows PC', ios: 'iPhone & iPad', android: 'Android' };
var DEFAULT_NOTIFY = 'caleb@froglet.studio,shombith@froglet.studio';
var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var CONTACT_SHEET = 'Contact';
var CONTACT_HEADERS = ['Received', 'Email', 'Topic', 'Message', 'Page', 'Id'];
var TOPICS = { support: 'Support question', bug: 'Bug report', report: 'Player report', delete: 'Delete my data', other: 'Other' };
var MESSAGE_MAX = 5000;

function prop_(name, fallback) {
  var v = PropertiesService.getScriptProperties().getProperty(name);
  return v ? v : (fallback || '');
}

function sheet_(name, headers) {
  name = name || SHEET;
  headers = headers || HEADERS;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.appendRow(headers);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  } else if (sh.getLastColumn() < headers.length) {        // a sheet made before a column was added
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
  }
  return sh;
}

/** A sheet cell never starts with = + - @, so a sign-up can't plant a formula. */
function cell_(v, max) {
  v = String(v == null ? '' : v).replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, max || 300);
  return /^[=+\-@]/.test(v) ? "'" + v : v;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function sign_(action, id) {
  var secret = prop_('APPROVE_SECRET');
  if (!secret) throw new Error('Set the APPROVE_SECRET script property (README.md).');
  var bytes = Utilities.computeHmacSha256Signature(action + ':' + id, secret);
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function findRow_(sh, id) {
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var ids = sh.getRange(2, COL.id, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === id) return i + 2;
  return 0;
}

// ---------------------------------------------------------------- the site's form

function doPost(e) {
  if (e && e.parameter && e.parameter.action) return decideFromLink_(e.parameter);   // the confirm page's button

  var data;
  try { data = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad_request' }); }
  if (data.website) return json_({ ok: true });                  // honeypot: a bot filled the hidden field
  if (data.kind === 'contact') return contact_(data);

  var email = String(data.email || '').trim().toLowerCase().slice(0, 254);
  var platform = PLATFORMS[data.platform] ? data.platform : '';
  if (!EMAIL_RE.test(email)) return json_({ ok: false, error: 'email' });
  if (!platform) return json_({ ok: false, error: 'platform' });

  // One request per email + platform every 10 minutes, so a double click or a script can't flood the inbox.
  var cache = CacheService.getScriptCache();
  var key = 'rq:' + Utilities.base64EncodeWebSafe(email + '|' + platform);
  if (cache.get(key)) return json_({ ok: true });

  var id = Utilities.getUuid();
  var heard = cell_(data.heard);
  var details = cell_(data.heard_other);
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sh = sheet_();
    var last = sh.getLastRow();
    if (last >= 2) {
      var rows = sh.getRange(2, COL.email, last - 1, COL.status - COL.email + 1).getValues();
      for (var i = 0; i < rows.length; i++) {
        if (String(rows[i][0]).replace(/^'/, '') === email && rows[i][1] === PLATFORMS[platform] &&
            rows[i][4] !== 'Declined') {
          cache.put(key, '1', 600);
          return json_({ ok: true });                            // already asked: don't email the team twice
        }
      }
    }
    sh.appendRow([new Date(), cell_(email), PLATFORMS[platform], heard, details, 'Pending', '', id, '']);
    cache.put(key, '1', 600);
  } finally {
    lock.releaseLock();
  }

  // Approved as it arrives: the store invite and the confirmation go out now, and the site says so.
  if (autoApprove_(platform)) {
    var result = decide_(id, 'approve');
    if (result.title === 'Approved') return json_({ ok: true, approved: true, platform: platform });
    notify_(id, email, platform, heard, details, result.message);  // the store said no: the team decides
  } else {
    notify_(id, email, platform, heard, details);
  }
  acknowledge_(email, platform);
  return json_({ ok: true });
}

function autoApprove_(platform) {
  return prop_('AUTO_APPROVE').toLowerCase().split(/[\s,]+/).indexOf(platform) >= 0;
}

// ---------------------------------------------------------------- the contact form

function contact_(data) {
  var email = String(data.email || '').trim().toLowerCase().slice(0, 254);
  var topic = TOPICS[data.topic] ? data.topic : '';
  var message = String(data.message || '').replace(/\r\n?/g, '\n').trim();
  if (!EMAIL_RE.test(email)) return json_({ ok: false, error: 'email' });
  if (!topic) return json_({ ok: false, error: 'topic' });
  if (message.length < 10) return json_({ ok: false, error: 'message' });
  message = message.slice(0, MESSAGE_MAX);

  // A double click, or one sender in a loop, sends one message a minute; and no more than 30 messages
  // reach the inbox in any 10 minutes, whoever sends them.
  var cache = CacheService.getScriptCache();
  var key = 'ct:' + Utilities.base64EncodeWebSafe(email);
  if (cache.get(key)) return json_({ ok: true });
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var burst = Number(cache.get('ct:burst') || 0);
    if (burst >= 30) return json_({ ok: false, error: 'busy' });
    cache.put('ct:burst', String(burst + 1), 600);
    cache.put(key, '1', 60);

    var id = Utilities.getUuid();
    var page = cell_(data.page, 200);
    sheet_(CONTACT_SHEET, CONTACT_HEADERS)
      .appendRow([new Date(), cell_(email), TOPICS[topic], cell_(message, MESSAGE_MAX), page, id]);
    var first = message.split('\n')[0].slice(0, 60);
    MailApp.sendEmail({
      to: prop_('CONTACT_TO', prop_('NOTIFY_TO', DEFAULT_NOTIFY)),
      subject: '[Cosmic Shore] ' + TOPICS[topic] + ': ' + first,
      body: message + '\n\n--\nFrom: ' + email + '\nTopic: ' + TOPICS[topic] + (page ? '\nPage: ' + page : '') +
            '\nSent from the contact form on www.froglet.games. Reply to answer them.',
      htmlBody: '<p style="white-space:pre-wrap">' + esc_(message) + '</p><hr><p style="color:#666">From: ' +
                esc_(email) + '<br>Topic: ' + esc_(TOPICS[topic]) + (page ? '<br>Page: ' + esc_(page) : '') +
                '<br>Sent from the contact form on www.froglet.games. Reply to answer them.</p>',
      replyTo: email,
      name: 'Cosmic Shore website'
    });
  } finally {
    lock.releaseLock();
  }
  return json_({ ok: true });
}

// ---------------------------------------------------------------- test sign-ups

/** "We got your request": the tester hears back at once, not only when someone gets to the inbox. */
function acknowledge_(email, platform) {
  if (prop_('ACK_EMAIL').toLowerCase() === 'off') return;
  var label = PLATFORMS[platform];
  MailApp.sendEmail({
    to: email,
    subject: 'We got your request to test Cosmic Shore',
    htmlBody: '<p>Hi,</p><p>Thanks for asking to test Cosmic Shore on <b>' + esc_(label) + '</b>. Your request is in, ' +
              'and we\'ll email you here as soon as you\'re approved, usually within a day or two.</p>' +
              '<p>Questions? Just reply to this email.</p><p>See you in the HyperSea,<br>The Froglet team</p>',
    body: 'Thanks for asking to test Cosmic Shore on ' + label + '. Your request is in, and we\'ll email you here as ' +
          'soon as you\'re approved, usually within a day or two.\n\nQuestions? Just reply to this email.\n\nThe Froglet team',
    replyTo: prop_('REPLY_TO', prop_('NOTIFY_TO', DEFAULT_NOTIFY).split(',')[0].trim()),
    name: 'Cosmic Shore'
  });
}

function notify_(id, email, platform, heard, details, autoFailed) {
  var url = ScriptApp.getService().getUrl();
  var link = function (action) {
    return url + '?action=' + action + '&id=' + encodeURIComponent(id) + '&sig=' + sign_(action, id);
  };
  var sheetUrl = SpreadsheetApp.getActiveSpreadsheet().getUrl();
  var label = PLATFORMS[platform];
  var html =
    (autoFailed ? '<p style="color:#b00"><b>Auto-approve failed:</b> ' + autoFailed + '</p>' : '') +
    '<p><b>' + esc_(email) + '</b> asked to test Cosmic Shore on <b>' + esc_(label) + '</b>.</p>' +
    '<p>How they heard about us: ' + esc_(heard) + (details ? ' (' + esc_(details) + ')' : '') + '</p>' +
    '<p><a href="' + link('approve') + '">Approve</a> (' + esc_(approveDoes_(platform)) + ')' +
    ' &nbsp;&middot;&nbsp; <a href="' + link('decline') + '">Decline</a> (no email is sent)</p>' +
    '<p><a href="' + sheetUrl + '">All requests</a></p>';
  MailApp.sendEmail({
    to: prop_('NOTIFY_TO', DEFAULT_NOTIFY),
    subject: 'Test request: ' + label + ' - ' + email,
    htmlBody: html,
    body: email + ' asked to test on ' + label + '. Approve: ' + link('approve') + ' Decline: ' + link('decline'),
    replyTo: email,
    name: 'Cosmic Shore test requests'
  });
}

// ---------------------------------------------------------------- the Approve / Decline links

/** The link opens a page with one button, so a mail scanner fetching the link decides nothing. */
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action !== 'approve' && p.action !== 'decline') return page_('Cosmic Shore test requests', 'Nothing to do here.');
  if (!p.id || p.sig !== sign_(p.action, p.id)) return page_('Link not valid', 'This link is broken or was changed.');
  var sh = sheet_();
  var row = findRow_(sh, p.id);
  if (!row) return page_('Not found', 'That request is no longer on the sheet.');
  var r = sh.getRange(row, 1, 1, HEADERS.length).getValues()[0];
  var email = String(r[COL.email - 1]).replace(/^'/, '');
  if (r[COL.status - 1] !== 'Pending')
    return page_('Already ' + String(r[COL.status - 1]).toLowerCase(), esc_(email) + ' was already ' +
                 String(r[COL.status - 1]).toLowerCase() + '.');
  var verb = p.action === 'approve' ? 'Approve' : 'Decline';
  var body =
    '<p>' + verb + ' <b>' + esc_(email) + '</b> for <b>' + esc_(r[COL.platform - 1]) + '</b>?</p>' +
    (p.action === 'approve' ? '<p>This ' + esc_(approveDoes_(platformKey_(r[COL.platform - 1]))) + '.</p>'
                            : '<p>No email is sent to them.</p>') +
    '<form method="post" action="' + esc_(ScriptApp.getService().getUrl()) + '" target="_top">' +
    '<input type="hidden" name="action" value="' + p.action + '">' +
    '<input type="hidden" name="id" value="' + esc_(p.id) + '">' +
    '<input type="hidden" name="sig" value="' + esc_(p.sig) + '">' +
    '<button type="submit">' + verb + '</button></form>';
  return page_(verb + ' test request', body);
}

function decideFromLink_(p) {
  if (!p.id || p.sig !== sign_(p.action, p.id)) return page_('Link not valid', 'This link is broken or was changed.');
  var result = decide_(p.id, p.action);
  return page_(result.title, result.message);
}

function page_(title, bodyHtml) {
  return HtmlService.createHtmlOutput(
    '<div style="font:16px/1.5 system-ui,sans-serif;max-width:480px;margin:48px auto;padding:0 16px">' +
    '<h2>' + esc_(title) + '</h2>' + bodyHtml + '</div>').setTitle(title);
}

// ---------------------------------------------------------------- deciding

function platformKey_(label) {
  return Object.keys(PLATFORMS).filter(function (k) { return PLATFORMS[k] === label; })[0];
}

/** What pressing Approve does for this platform, as the team reads it. */
function approveDoes_(platform) {
  if (platform === 'ios' && ascConfigured_()) return 'adds them to the TestFlight group, so Apple emails the invite, and emails them the steps';
  if (platform === 'android' && prop_('PLAY_TESTER_GROUP')) return 'adds them to the Play tester group and emails them the opt-in link';
  return 'emails them the ' + PLATFORMS[platform] + ' instructions';
}

function decide_(id, action) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sh = sheet_();
    var row = findRow_(sh, id);
    if (!row) return { title: 'Not found', message: 'That request is no longer on the sheet.' };
    var r = sh.getRange(row, 1, 1, HEADERS.length).getValues()[0];
    var email = String(r[COL.email - 1]).replace(/^'/, '');
    var status = r[COL.status - 1];
    if (status !== 'Pending')
      return { title: 'Already ' + String(status).toLowerCase(), message: esc_(email) + ' was already ' + String(status).toLowerCase() + '.' };
    var note = '';
    if (action === 'approve') {
      var key = platformKey_(r[COL.platform - 1]);
      var invite;
      try {
        invite = storeInvite_(email, key);
      } catch (err) {
        // The store said no: nothing goes to the tester, the row stays Pending, and Approve can be pressed again.
        sh.getRange(row, COL.invite).setValue(cell_('Failed ' + new Date().toISOString().slice(0, 16) + ': ' + err.message, 500));
        return { title: 'Store invite failed', message: esc_(email) + ' was not added: ' + esc_(err.message) +
                 '<br>Nothing was sent to them and the request is still pending. Fix the setup (README.md, ' +
                 '"Store invites"), then press Approve again.' };
      }
      sendConfirmation_(email, key, invite);
      sh.getRange(row, COL.status).setValue('Approved');
      sh.getRange(row, COL.invite).setValue(invite.note);
      note = invite.done ? ' ' + esc_(invite.note) + '.' : '';
    } else {
      sh.getRange(row, COL.status).setValue('Declined');
    }
    sh.getRange(row, COL.decided).setValue(new Date());
    return action === 'approve'
      ? { title: 'Approved', message: 'The confirmation email went to ' + esc_(email) + '.' + note }
      : { title: 'Declined', message: esc_(email) + ' was declined. No email was sent.' };
  } finally {
    lock.releaseLock();
  }
}

function sendConfirmation_(email, platform, invite) {
  var label = PLATFORMS[platform];
  var steps = [invite && invite.done ? inviteSteps_(platform) : '', prop_('INSTRUCTIONS_' + String(platform).toUpperCase())]
    .filter(String).join('\n\n') ||
    'We\'ll send your ' + label + ' build or invitation in a separate email shortly.';
  var paragraphs = steps.split(/\n\s*\n/).map(function (p) {
    return '<p>' + esc_(p).replace(/\n/g, '<br>').replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>') + '</p>';
  }).join('');
  MailApp.sendEmail({
    to: email,
    subject: 'You\'re in: the Cosmic Shore ' + label + ' test',
    htmlBody: '<p>Hi,</p><p>Thanks for asking to test Cosmic Shore. You\'re approved for the <b>' + esc_(label) +
              '</b> test.</p>' + paragraphs +
              '<p>Reply to this email with anything you find, or any questions.</p><p>See you in the HyperSea,<br>The Froglet team</p>',
    body: 'You\'re approved for the Cosmic Shore ' + label + ' test.\n\n' + steps +
          '\n\nReply to this email with anything you find, or any questions.\n\nThe Froglet team',
    replyTo: prop_('REPLY_TO', prop_('NOTIFY_TO', DEFAULT_NOTIFY).split(',')[0].trim()),
    name: 'Cosmic Shore'
  });
}

// ---------------------------------------------------------------- the sheet's menu

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Testers')
    .addItem('Approve selected rows (sends the confirmation email)', 'approveSelected')
    .addItem('Decline selected rows', 'declineSelected')
    .addSeparator()
    .addItem('Check store invite setup (TestFlight, Google Play)', 'checkInviteSetup')
    .addToUi();
}

function approveSelected() { decideSelected_('approve'); }
function declineSelected() { decideSelected_('decline'); }

function decideSelected_(action) {
  var sh = SpreadsheetApp.getActiveSheet();
  if (sh.getName() !== SHEET) { SpreadsheetApp.getUi().alert('Select rows on the "' + SHEET + '" sheet.'); return; }
  var range = sh.getActiveRange();
  var done = 0, skipped = 0, failed = [];
  for (var row = Math.max(2, range.getRow()); row <= range.getLastRow(); row++) {
    var id = String(sh.getRange(row, COL.id).getValue());
    if (!id) continue;
    var res = decide_(id, action);
    if (res.title === 'Approved' || res.title === 'Declined') done++;
    else if (res.title === 'Store invite failed') failed.push(String(sh.getRange(row, COL.email).getValue()));
    else skipped++;
  }
  SpreadsheetApp.getUi().alert((action === 'approve' ? 'Approved ' : 'Declined ') + done +
                               (skipped ? '; ' + skipped + ' were already decided' : '') +
                               (failed.length ? '; the store invite failed for ' + failed.join(', ') +
                                ' (see the Store invite column; they are still pending)' : '') + '.');
}
