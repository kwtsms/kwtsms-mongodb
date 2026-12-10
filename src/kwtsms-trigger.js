/*
FILE:      src/kwtsms-trigger.js
CREATED:   2026-11-27 01:40 +03
TASK:      job 149 (kwtSMS MongoDB Atlas add-on v0.1)
AUTHOR:    kwtSMS
WHAT:      One generic Atlas Function for a DATABASE trigger (insert events). Builds an SMS from a
           {{field}} template, cleans it, normalises the phone number, applies the safety limits, claims
           the event in the kwtsms_log collection, then sends through the kwtSMS API (POST, JSON).
WHY:       Atlas developers get SMS from a document insert without running a server. Self-contained and
           dependency-free because the Atlas runtime has no global HTTP client, no npm client fit and a Node 10 API shim.
USAGE:     Atlas UI: Streaming Data > Triggers > Add Trigger > Database > Event Type Function, paste this
           whole file, set the Match Expression { "fullDocument.sendSms": true } (see README), create the
           Values listed in README. The same file is loaded unchanged by examples/worker.js (Node 18).
DEPENDS:   Atlas Function runtime (context.http, context.values, context.services), Values:
           kwtsmsUsername, kwtsmsPassword (Secret-linked), kwtsmsSenderId, kwtsmsTemplate, kwtsmsTestMode ...
           Runtime facts: docs/plans/mongodb-atlas-spike.md. The Atlas runtime lacks several modern
           built-ins and Unicode property classes, so this file uses explicit Unicode ranges only.
*/

const VERSION = '0.1.0';
const API_SEND_URL = 'https://www.kwtsms.com/API/send/';
const LOG_COLLECTION = 'kwtsms_log';
const MAX_EVENT_AGE_SEC = 600; // 2026-11-27 01:40 +03: skip events older than 10 min (replay after a resume), job 149
const KEEP_DAYS = 30;          // 2026-11-27 01:40 +03: log rows older than this are pruned, job 149
const MAX_SEGMENTS = 7;        // the API rejects more than 7 pages (ERR012)
const DEFAULT_DAILY_CAP = 200;
const DEFAULT_HOURLY_PER_NUMBER = 3;
const TEST_SENDER = 'KWT-SMS';

// 2026-11-27 01:40 +03: GSM 03.38 basic set and extension table, written as escapes so the file stays ASCII.
// Extension characters count as 2 septets. Used for the segment maths only.
const GSM_BASIC = '@\u00A3$\u00A5\u00E8\u00E9\u00F9\u00EC\u00F2\u00C7\n\u00D8\u00F8\r\u00C5\u00E5\u0394_\u03A6\u0393' +
  '\u039B\u03A9\u03A0\u03A8\u03A3\u0398\u039E\u00C6\u00E6\u00DF\u00C9 !"#\u00A4%&\'()*+,-./0123456789:;<=>?' +
  '\u00A1ABCDEFGHIJKLMNOPQRSTUVWXYZ\u00C4\u00D6\u00D1\u00DC\u00A7\u00BFabcdefghijklmnopqrstuvwxyz' +
  '\u00E4\u00F6\u00F1\u00FC\u00E0';
const GSM_EXT = '^{}\\[~]|\u20AC';

// 2026-11-27 01:40 +03: short readable reasons for the API error codes (no raw API text is stored).
const ERR_REASONS = {
  ERR001: 'API is disabled on the kwtSMS account',
  ERR002: 'a required API parameter is missing',
  ERR003: 'wrong API username or password',
  ERR004: 'the account has no API access',
  ERR005: 'the kwtSMS account is blocked',
  ERR006: 'no valid number was submitted',
  ERR008: 'the Sender ID is banned',
  ERR009: 'the message is empty',
  ERR010: 'the balance is zero',
  ERR011: 'not enough credits',
  ERR012: 'the message is too long (more than 7 pages)',
  ERR013: 'the send queue is full, try again later',
  ERR024: 'this IP is not on the API IP whitelist (check the Atlas egress IPs)',
  ERR025: 'the number is invalid',
  ERR026: 'no route for this country, ask kwtSMS to activate it',
  ERR027: 'HTML tags are not allowed in the message',
  ERR028: 'the same number was messaged too soon',
  ERR031: 'the message was rejected (bad language)',
  ERR032: 'the message was rejected (spam)',
  ERR034: 'this IP is a banned proxy or VPN',
  ERR035: 'the daily international SMS limit is reached',
  ERR036: 'emoji are not supported',
  // 2026-12-10 10:21 +03: ERR037 added (live 2027-01-01), #466
  ERR037: 'HTTPS required, plain http is refused from 2027-01-01 (use https://www.kwtsms.com/API/)'
};

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function getValue(name) {
  try { return context.values.get(name); } catch (e) { return undefined; }
}

function textOf(v) { return v === undefined || v === null ? '' : String(v); }

function intValue(name, def) {
  const v = getValue(name);
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? n : def;
}

// Kill switch: only an explicit off value turns the add-on off; unset means on (test mode still protects).
function isOff(v) {
  if (v === 0 || v === false) return true;
  const s = textOf(v).trim().toLowerCase();
  return s === '0' || s === 'false' || s === 'off' || s === 'no';
}

// 2026-11-27 01:40 +03: LIVE only for the exact value 0 or "0". Unset, "0 ", "1", "yes", anything else = test mode.
// Why: a typo must never switch real sending on (Boss rule: test mode default ON and on invalid value).
function isLive(v) { return v === 0 || v === '0'; }

function listValue(name, def) {
  const v = getValue(name);
  if (v === undefined || v === null || v === '') return def;
  const arr = Array.isArray(v) ? v : String(v).split(',');
  const out = arr.map(function (x) { return String(x).trim(); }).filter(function (x) { return /^\d{1,4}$/.test(x); });
  return out.length ? out : def;
}

function readConfig() {
  const rawMode = getValue('kwtsmsTestMode');
  const live = isLive(rawMode);
  return {
    version: VERSION,
    live: live,
    test: !live,
    modeValueOdd: !live && rawMode !== undefined && rawMode !== null && rawMode !== '' && rawMode !== '1' && rawMode !== 1,
    enabled: !isOff(getValue('kwtsmsEnabled')),
    username: textOf(getValue('kwtsmsUsername')),
    password: textOf(getValue('kwtsmsPassword')),
    senderId: textOf(getValue('kwtsmsSenderId')).trim(),
    template: textOf(getValue('kwtsmsTemplate')),
    templateAr: textOf(getValue('kwtsmsTemplateAr')),
    phoneField: textOf(getValue('kwtsmsPhoneField')).trim() || 'phone',
    langField: textOf(getValue('kwtsmsLangField')).trim() || 'lang',
    optInField: textOf(getValue('kwtsmsOptInField')).trim() || 'sendSms',
    allowedCodes: listValue('kwtsmsAllowedCountryCodes', ['965']),
    dailyCap: intValue('kwtsmsDailyCap', DEFAULT_DAILY_CAP),
    hourlyPerNumber: intValue('kwtsmsHourlyPerNumber', DEFAULT_HOURLY_PER_NUMBER),
    fieldRules: fieldRules(getValue('kwtsmsFieldRules')), // 2026-11-29 13:06 +03: security #1854 M1
    serviceName: textOf(getValue('kwtsmsServiceName')).trim() || 'mongodb-atlas'
  };
}

// 2026-11-27 01:40 +03: every line says TEST MODE while test=1, so nobody mistakes a test run for a live one.
function makeLogger(cfg) {
  const tag = '[kwtsms-mongodb ' + VERSION + ']' + (cfg.test ? ' TEST MODE' : '');
  return function (msg) { console.log(tag + ' ' + msg); };
}

// Error text for logs: never the password, never long.
function safeErr(e, cfg) {
  let m = e && e.message ? String(e.message) : String(e);
  if (cfg && cfg.password) m = m.split(cfg.password).join('***');
  return m.length > 200 ? m.slice(0, 200) : m;
}

// 2026-11-29 13:06 +03: security #1854 L1: 96550001234 -> 965XXXX1234 for log lines.
function maskPhone(n) {
  const s = String(n);
  return s.length > 7 ? s.slice(0, 3) + 'XXXX' + s.slice(-4) : 'XXXX';
}

function getPath(obj, path) {
  const parts = String(path).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (p === '__proto__' || p === 'constructor' || p === 'prototype') return undefined;
    cur = cur[p];
  }
  return cur;
}

// 2026-11-27 01:40 +03: type-aware to string. Handles Int32, Long, Double, Decimal128 (driver objects or
// extended JSON), Date, ObjectId. Arrays and plain objects give null.
function toText(v) {
  if (v === null || v === undefined) return null;
  const t = typeof v;
  if (t === 'string') return v;
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'number') {
    if (!isFinite(v)) return null;
    return Math.abs(v) < 1e21 ? String(v) : null;
  }
  if (t !== 'object') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString();
  if (Array.isArray(v)) return null;
  const ext = ['$numberDecimal', '$numberLong', '$numberInt', '$numberDouble'];
  for (let i = 0; i < ext.length; i++) {
    if (v[ext[i]] !== undefined) return toText(String(v[ext[i]]));
  }
  if (typeof v.value === 'number' || typeof v.value === 'string') return toText(v.value);
  if (typeof v.toString === 'function' && v.toString !== Object.prototype.toString) {
    let s = String(v.toString());
    if (s.indexOf('[object') === 0) return null;
    if (/^-?\d+(\.\d+)?[eE]\+?\d+$/.test(s)) {
      const n = Number(s);
      s = isFinite(n) && Math.abs(n) < 1e21 ? String(n) : s;
    }
    return s;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Phone
// ---------------------------------------------------------------------------------------------

// Arabic-Indic U+0660-0669 and Persian U+06F0-06F9 digits to ASCII (explicit ranges, no \p).
function asciiDigits(s) {
  return String(s).replace(/[\u0660-\u0669\u06F0-\u06F9]/g, function (ch) {
    const c = ch.charCodeAt(0);
    return String(c >= 0x06F0 ? c - 0x06F0 : c - 0x0660);
  });
}

// Returns { ok, number, reason }. Country code 965 is prepended only for an 8-digit Kuwait local number.
function normalizePhone(raw, allowedCodes) {
  let s = toText(raw);
  if (s === null) return { ok: false, reason: 'phone field is not a number or text' };
  s = asciiDigits(s).trim();
  if (/[A-Za-z@]/.test(s)) return { ok: false, reason: 'phone field is not a phone number' };
  s = s.replace(/^(\d+)\.0+$/, '$1'); // a Double like 96550000000.0
  let d = s.replace(/\D/g, '');
  if (!d) return { ok: false, reason: 'phone field has no digits' };
  d = d.replace(/^0+/, '');
  if (d.length === 8) d = '965' + d;
  if (d.length < 8) return { ok: false, reason: 'phone number is too short (' + d.length + ' digits)' };
  if (d.length > 15) return { ok: false, reason: 'phone number is too long (' + d.length + ' digits)' };
  let allowed = false;
  for (let i = 0; i < allowedCodes.length; i++) {
    if (d.indexOf(allowedCodes[i]) === 0) { allowed = true; break; }
  }
  if (!allowed) return { ok: false, reason: 'country code not allowed (allowed: ' + allowedCodes.join(',') + ')' };
  if (d.indexOf('965') === 0 && d.length !== 11) {
    return { ok: false, reason: 'Kuwait number must have 8 digits after 965' };
  }
  return { ok: true, number: d };
}

// ---------------------------------------------------------------------------------------------
// Message
// ---------------------------------------------------------------------------------------------

function isStrippedCodePoint(cp) {
  if (cp < 0x20) return cp !== 0x09 && cp !== 0x0A;      // C0 controls, keep TAB and LF
  if (cp >= 0x7F && cp <= 0x9F) return true;             // DEL and C1 controls
  if (cp === 0x00AD) return true;                        // soft hyphen
  if (cp >= 0x200B && cp <= 0x200F) return true;         // ZWSP, ZWNJ, ZWJ, LRM, RLM
  if (cp >= 0x2028 && cp <= 0x202E) return true;         // line/paragraph separators, bidi embeddings
  if (cp === 0x2060 || cp === 0xFEFF || cp === 0xFFFC) return true;
  if (cp >= 0x2066 && cp <= 0x2069) return true;         // bidi isolates
  if (cp === 0x20E3 || (cp >= 0xFE00 && cp <= 0xFE0F)) return true;
  if (cp >= 0x2600 && cp <= 0x27BF) return true;         // misc symbols, dingbats
  if (cp >= 0x1F000 && cp <= 0x1FAFF) return true;       // emoji blocks (PRD list, merged)
  if (cp >= 0xE0000 && cp <= 0xE007F) return true;       // tags block
  return false;
}

// 2026-11-27 01:40 +03: clean AFTER the template is filled (a field value can carry emoji or hidden chars).
// Same rules as the PRD clean_message: Arabic text is kept, Arabic and Persian digits become ASCII.
function cleanMessage(text) {
  let s = asciiDigits(textOf(text)).replace(/\r\n?/g, '\n');
  const out = [];
  for (const ch of s) {
    if (!isStrippedCodePoint(ch.codePointAt(0))) out.push(ch);
  }
  s = out.join('').replace(/<[^>]*>/g, '');
  return s.trim();
}

// Segments: GSM-7 160 / 153, Unicode 70 / 67, counted by code points.
function countSegments(text) {
  let units = 0;
  let gsm = true;
  let points = 0;
  for (const ch of text) {
    points++;
    if (!gsm) continue;
    if (GSM_BASIC.indexOf(ch) !== -1) units += 1;
    else if (GSM_EXT.indexOf(ch) !== -1) units += 2;
    else gsm = false;
  }
  if (points === 0) return 0;
  if (gsm) return units <= 160 ? 1 : Math.ceil(units / 153);
  return points <= 70 ? 1 : Math.ceil(points / 67);
}

// {{field}} with dotted paths. A missing or empty field is reported, never replaced by blank.
// 2026-11-29 13:06 +03: security #1854 M1: document fields may be typed by end users (signups, orders, forms).
// A value that looks like a link, an e-mail, or text with a long number in it ("Call 9xxxxxxx") is refused and
// the document is skipped, so nobody can make the owner's Sender ID send their text. Plain numbers (order ids,
// codes, amounts) pass. Optional Value kwtsmsFieldRules sets a stricter rule per field:
// "first_name=letters:20, code=digits:8, note=text:60".
const DEFAULT_MAX_FIELD = 60;
const LINK_RE = /(https?:|www\.|:\/\/|[\/@\\]|[A-Za-z0-9\-]+\.[A-Za-z]{2,}\b)/i;
const LETTERS_RE = /^[A-Za-z\u00C0-\u024F\u0600-\u06FF\u0750-\u077F' \-]+$/; // Latin, Arabic (ASCII escapes only)

function fieldRules(v) {
  const out = {};
  textOf(v).split(',').forEach(function (part) {
    const m = /^\s*([A-Za-z0-9_.\-]+)\s*=\s*(letters|digits|text)\s*:\s*(\d{1,3})\s*$/.exec(part);
    if (m) out[m[1]] = { kind: m[2], max: Number(m[3]) };
  });
  return out;
}

// Returns '' when the value is safe, else the reason it was refused.
function unsafeValue(v, rule) {
  const s = v.trim();
  const max = rule ? rule.max : DEFAULT_MAX_FIELD;
  if (s.length > max) return 'longer than ' + max;
  if (rule && rule.kind === 'letters' && !LETTERS_RE.test(s)) return 'not letters only';
  if (rule && rule.kind === 'digits' && !/^\d+$/.test(s)) return 'not digits only';
  if (/^[\d\s.,:\-#+]+$/.test(s)) return '';            // a plain number, amount, date or time
  if (LINK_RE.test(s)) return 'looks like a link or e-mail';
  if (/\d{5,}/.test(s.replace(/[\s\-]/g, ''))) return 'text with a long number';
  return '';
}

function fillTemplate(tpl, doc, rules) {
  const missing = [];
  const unsafe = [];
  const text = tpl.replace(/\{\{\s*([A-Za-z0-9_.\-]+)\s*\}\}/g, function (m, path) {
    const v = toText(getPath(doc, path));
    if (v === null || v.trim() === '') { missing.push(path); return ''; }
    const why = unsafeValue(cleanMessage(v), rules && rules[path]); // checked as it will be sent (HTML, emoji removed)
    if (why) { unsafe.push(path + ' (' + why + ')'); return ''; }
    return v;
  });
  return { text: text, missing: missing, unsafe: unsafe };
}

// ---------------------------------------------------------------------------------------------
// Event checks
// ---------------------------------------------------------------------------------------------

function eventSeconds(ct) {
  if (ct === null || ct === undefined) return null;
  if (ct instanceof Date) return ct.getTime() / 1000;
  if (typeof ct === 'number') return ct;
  if (typeof ct.getHighBits === 'function') return ct.getHighBits();
  if (typeof ct.high === 'number') return ct.high;
  if (typeof ct.t === 'number') return ct.t;
  if (ct.$timestamp && typeof ct.$timestamp.t === 'number') return ct.$timestamp.t;
  // 2026-11-27 03:00 +03: live Atlas test (job 149): clusterTime is a BSON Timestamp with no own keys and no
  // getHighBits; only toJSON() gives {"$timestamp":{"t":...,"i":...}}. Without this the 10 minute age check never ran.
  if (typeof ct.toJSON === 'function') {
    try {
      const j = ct.toJSON();
      if (j && j.$timestamp && typeof j.$timestamp.t === 'number') return j.$timestamp.t;
    } catch (e) { /* fall through to null */ }
  }
  return null;
}

// Dedupe key: the change event resume token, else namespace + document id.
function eventKey(ev) {
  const id = ev && ev._id;
  let tok = null;
  if (id && typeof id === 'object' && typeof id._data === 'string') tok = id._data;
  else if (typeof id === 'string') tok = id;
  if (!tok && ev && ev.documentKey && ev.ns) {
    const dk = toText(ev.documentKey._id);
    if (dk) tok = ev.ns.db + '.' + ev.ns.coll + ':' + dk;
  }
  return tok ? 'kw:' + tok : null;
}

function isDuplicateKeyError(e) {
  if (!e) return false;
  if (e.code === 11000 || e.errorCode === 11000) return true;
  return /E11000|duplicate key/i.test(String(e.message || e));
}

function simpleHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 1000003;
  return h;
}

// Config errors are the only thing that throws, so the Trigger shows red in Atlas.
function configError(msg) {
  const e = new Error('kwtSMS config: ' + msg);
  e.kwtsmsConfig = true;
  return e;
}

// ---------------------------------------------------------------------------------------------
// API call
// ---------------------------------------------------------------------------------------------

async function apiSend(cfg, to, message) {
  const body = {
    username: cfg.username,
    password: cfg.password,
    sender: cfg.live ? cfg.senderId : (cfg.senderId || TEST_SENDER),
    mobile: to,
    message: message,
    // 2026-11-27 06:30 +03: string "1"/"0" as the API documentation and QA SOP section 3 say (job 149 incident)
    test: cfg.test ? '1' : '0'
  };
  let resp;
  try {
    resp = await context.http.post({
      url: API_SEND_URL,
      headers: {
        'Content-Type': ['application/json'],
        'Accept': ['application/json'],
        'User-Agent': ['kwtsms-mongodb/' + VERSION]
      },
      // 2026-11-27 06:10 +03: send a JSON string, never encodeBodyAsJSON. Atlas encodes that as Extended JSON
      // ({"test":{"$numberLong":"1"}}), the gateway ignored test and 6+ REAL SMS went out in the live test
      // (echo check tmp/mongodb/incident/echo.txt). Job 149 incident.
      body: JSON.stringify(body)
    });
  } catch (e) {
    return { ok: false, code: 'NETWORK', reason: 'could not reach kwtSMS: ' + safeErr(e, cfg) };
  }
  let data = null;
  try {
    const raw = resp && resp.body;
    const txt = raw && typeof raw.text === 'function' ? raw.text() : (typeof raw === 'string' ? raw : null);
    data = txt ? JSON.parse(txt) : (raw && typeof raw === 'object' ? raw : null);
  } catch (e) { data = null; }
  if (!data || typeof data !== 'object') {
    return { ok: false, code: 'BAD_RESPONSE', reason: 'unreadable answer from kwtSMS (HTTP ' + (resp && resp.statusCode) + ')' };
  }
  if (data.result === 'OK') {
    // 2026-11-29 01:22 +03: "test": true in the answer = the account's own Test mode forced test=1 (release checklist 1.4, job 167)
    const t = data.test;
    return { ok: true, msgId: textOf(data['msg-id']), balance: data['balance-after'], accountTest: t === true || t === 1 || t === '1' };
  }
  const code = textOf(data.code) || 'UNKNOWN';
  return { ok: false, code: code, reason: ERR_REASONS[code] || ('kwtSMS error ' + code) };
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function handleEvent(ev) {
  const cfg = readConfig();
  const log = makeLogger(cfg);
  const skip = function (why) { log('skipped: ' + why); return { status: 'skipped', reason: why }; };

  if (cfg.modeValueOdd) log('kwtsmsTestMode has an unexpected value, staying in TEST MODE (live needs exactly 0)');
  if (!cfg.enabled) return skip('kwtsmsEnabled is off (kill switch)');

  const ns = ev && ev.ns;
  if (!ns || !ns.db || !ns.coll) return skip('event has no namespace');
  if (ns.coll === LOG_COLLECTION) return skip('loop guard: the trigger watches ' + LOG_COLLECTION);
  if (ev.operationType !== 'insert') return skip('operation ' + ev.operationType + ' (v0.1 handles insert only)');

  const nowMs = Date.now();
  const evSec = eventSeconds(ev.clusterTime);
  if (evSec === null) log('warning: event age unknown (no clusterTime), continuing');
  else if (nowMs / 1000 - evSec > MAX_EVENT_AGE_SEC) return skip('event older than 10 minutes');

  const doc = ev.fullDocument;
  if (!doc || typeof doc !== 'object') return skip('no fullDocument (enable Full Document on the trigger)');
  if (getPath(doc, cfg.optInField) !== true) return skip('document is not opted in (' + cfg.optInField + ' is not true)');

  const key = eventKey(ev);
  if (!key) return skip('event has no id to dedupe on');

  // Config errors throw (Trigger turns red). Nothing secret goes into the message.
  if (!cfg.username) throw configError('Value kwtsmsUsername is missing');
  if (!cfg.password) throw configError('Value kwtsmsPassword is missing');
  if (cfg.live && !cfg.senderId) throw configError('Value kwtsmsSenderId is missing (needed when test mode is off)');

  const lang = textOf(toText(getPath(doc, cfg.langField))).trim().toLowerCase();
  const tpl = lang === 'ar' && cfg.templateAr ? cfg.templateAr : cfg.template;
  if (!tpl) throw configError('Value kwtsmsTemplate is missing');

  const ph = normalizePhone(getPath(doc, cfg.phoneField), cfg.allowedCodes);
  if (!ph.ok) return skip('phone: ' + ph.reason);

  const filled = fillTemplate(tpl, doc, cfg.fieldRules);
  if (filled.missing.length) return skip('template field missing or empty: ' + filled.missing.join(', '));
  // 2026-11-29 13:06 +03: security #1854 M1: never send user-typed links or numbers in the owner's name.
  if (filled.unsafe.length) return skip('template field refused: ' + filled.unsafe.join(', '));
  const message = cleanMessage(filled.text);
  if (!message) return skip('message is empty after cleaning');
  const segments = countSegments(message);
  if (segments > MAX_SEGMENTS) return skip('message is ' + segments + ' pages, the limit is ' + MAX_SEGMENTS);

  let coll;
  try {
    coll = context.services.get(cfg.serviceName).db(ns.db).collection(LOG_COLLECTION);
  } catch (e) {
    throw configError('cannot open data source "' + cfg.serviceName + '" (set the Value kwtsmsServiceName to the Service Name under Linked Data Sources): ' + safeErr(e, cfg));
  }

  // Limits are counted in kwtsms_log. At-most-once claim below; counts can overshoot by a few under bursts.
  try {
    const dayAgo = new Date(nowMs - 86400000);
    const hourAgo = new Date(nowMs - 3600000);
    const today = await coll.count({ createdAt: { $gte: dayAgo } });
    if (today >= cfg.dailyCap) return skip('daily cap reached (' + cfg.dailyCap + ' per 24 h)');
    const perNumber = await coll.count({ to: ph.number, createdAt: { $gte: hourAgo } });
    if (perNumber >= cfg.hourlyPerNumber) return skip('hourly limit for this number reached (' + cfg.hourlyPerNumber + ')');
  } catch (e) {
    return skip('could not read ' + LOG_COLLECTION + ' for the limits: ' + safeErr(e, cfg));
  }

  // 2026-11-27 01:40 +03: claim first. _id = event key is the unique constraint (Atlas Functions cannot
  // create indexes, so no extra index is needed). Duplicate = the event was already handled: do not send.
  // Any other error: do not send either (at-most-once, fail closed).
  try {
    await coll.insertOne({ _id: key, status: 'claimed', test: cfg.test, to: ph.number, createdAt: new Date(nowMs) });
  } catch (e) {
    if (isDuplicateKeyError(e)) return skip('duplicate event ' + key + ' (already claimed), nothing sent');
    log('claim failed, nothing sent: ' + safeErr(e, cfg));
    return { status: 'aborted', reason: 'claim failed' };
  }

  const res = await apiSend(cfg, ph.number, message);
  let row;
  if (res.ok) {
    row = { status: 'sent', msgId: res.msgId, updatedAt: new Date() };
    // 2026-11-29 13:06 +03: security #1854 L1: the function log shows a masked number (the kwtsms_log row keeps it).
    log('sent to ' + maskPhone(ph.number) + ' msg-id=' + res.msgId + ' balance-after=' + res.balance + ' key=' + key);
    // 2026-11-29 01:22 +03: live mode but the account's Test mode is on: say it was queued as a test, not delivered (job 167)
    if (res.accountTest && !cfg.test) {
      row.test = true;
      log('queued as a TEST, not delivered: Test mode is on in your kwtSMS account. Turn it off there to deliver.');
    }
  } else {
    row = { status: 'failed', errorCode: res.code, reason: res.reason, updatedAt: new Date() };
    log('failed ' + res.code + ': ' + res.reason + ' key=' + key);
  }
  try {
    await coll.updateOne({ _id: key }, { $set: row });
  } catch (e) {
    log('could not update the log row: ' + safeErr(e, cfg));
  }

  // Housekeeping instead of a TTL index: about 1 run in 20 deletes rows older than KEEP_DAYS.
  if (shouldPrune(key)) {
    try { await coll.deleteMany({ createdAt: { $lt: new Date(nowMs - KEEP_DAYS * 86400000) } }); } catch (e) { /* best effort */ }
  }
  return { status: row.status, key: key, errorCode: row.errorCode, msgId: row.msgId, segments: segments };
}

function shouldPrune(key) { return simpleHash(key) % 20 === 0; }

exports = async function (changeEvent) {
  try {
    return await handleEvent(changeEvent);
  } catch (e) {
    if (e && e.kwtsmsConfig) throw e;
    // A per-document failure must not throw: a throw re-fires or suspends the trigger.
    // 2026-11-29 13:06 +03: security #1854 L2: redact the password on this path too.
    console.log('[kwtsms-mongodb ' + VERSION + '] unexpected error: ' + safeErr(e, { password: textOf(getValue('kwtsmsPassword')) }));
    return { status: 'error' };
  }
};

// Test and worker hooks (harmless in Atlas).
exports.VERSION = VERSION;
exports.internals = {
  normalizePhone: normalizePhone, cleanMessage: cleanMessage, countSegments: countSegments,
  fillTemplate: fillTemplate, toText: toText, shouldPrune: shouldPrune, eventKey: eventKey
};
