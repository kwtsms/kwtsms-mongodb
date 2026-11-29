/*
FILE:      tests/trigger.test.js
CREATED:   2026-11-27 01:41 +03
TASK:      job 149
AUTHOR:    kwtSMS
WHAT:      Unit tests for src/kwtsms-trigger.js with a fake Atlas context (http, values, mongodb service).
WHY:       The function is pasted into Atlas, so it must be proven offline first: no live send, no Atlas.
USAGE:     node --test tests/        (Node 18+, no dependencies)
DEPENDS:   node:test, node:assert, node:fs, node:vm. Phone numbers here are fakes (96550000000 style).
*/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC_PATH = path.join(__dirname, '..', 'src', 'kwtsms-trigger.js');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');
const PASSWORD = 'S3cretPw!x9';

// Load the function the way Atlas does: a body with free `context`, `console` and an `exports` to assign.
function load(context, con) {
  const wrapper = new Function('context', 'exports', 'console', SRC + '\nreturn exports;');
  return wrapper(context, undefined, con);
}

function makeEnv(valueOverrides, opts) {
  opts = opts || {};
  const logs = [];
  const requests = [];
  const rows = new Map();
  const state = { insertError: null, countError: null };
  const values = Object.assign({
    kwtsmsUsername: 'fake_user',
    kwtsmsPassword: PASSWORD,
    kwtsmsSenderId: 'MY-SENDER',
    kwtsmsTemplate: 'Order {{order.id}} confirmed, {{name}}',
    kwtsmsTemplateAr: '\u062a\u0645 \u062a\u0623\u0643\u064a\u062f \u0637\u0644\u0628\u0643 {{order.id}} {{name}}',
    kwtsmsPhoneField: 'phone'
  }, valueOverrides || {});
  for (const k of Object.keys(values)) if (values[k] === undefined) delete values[k];

  const coll = {
    async insertOne(d) {
      if (state.insertError) throw state.insertError;
      if (rows.has(d._id)) {
        const e = new Error('E11000 duplicate key error collection: x.kwtsms_log index: _id_ dup key');
        e.code = 11000;
        throw e;
      }
      rows.set(d._id, Object.assign({}, d));
      return { insertedId: d._id };
    },
    async updateOne(q, u) { Object.assign(rows.get(q._id), u.$set); return { matchedCount: 1 }; },
    async count(q) {
      if (state.countError) throw state.countError;
      let n = 0;
      for (const r of rows.values()) {
        if (q.to && r.to !== q.to) continue;
        if (q.createdAt && q.createdAt.$gte && r.createdAt < q.createdAt.$gte) continue;
        n++;
      }
      return n;
    },
    async deleteMany(q) {
      let n = 0;
      for (const [k, r] of rows) if (r.createdAt < q.createdAt.$lt) { rows.delete(k); n++; }
      return { deletedCount: n };
    }
  };
  const respond = opts.respond || (() => ({ result: 'OK', 'msg-id': 'abc123', numbers: 1, 'points-charged': 1, 'balance-after': 99 }));
  const context = {
    values: { get: (n) => values[n] },
    http: {
      async post(raw) {
        // 2026-11-27 06:10 +03: behave like Atlas: the body must be a JSON string sent as is. An object body or
        // encodeBodyAsJSON would reach the gateway as Extended JSON and lose test=1 (job 149 real-SMS incident).
        if (raw.encodeBodyAsJSON || typeof raw.body !== 'string') throw new Error('body must be a JSON string, no encodeBodyAsJSON');
        const req = Object.assign({}, raw, { body: JSON.parse(raw.body) });
        if (req.body.test !== '1' && req.body.test !== '0') throw new Error('test must be the string "1" or "0" on the wire');
        requests.push(JSON.parse(JSON.stringify(req)));
        const r = respond(req);
        if (r instanceof Error) throw r;
        return { statusCode: 200, body: { text: () => JSON.stringify(r) } };
      }
    },
    services: { get: () => ({ db: () => ({ collection: () => coll }) }) }
  };
  const con = { log: (...a) => logs.push(a.join(' ')) };
  const fn = load(context, con);
  return { fn, logs, requests, rows, state, values };
}

let seq = 0;
function evt(doc, over) {
  seq++;
  return Object.assign({
    _id: { _data: 'tok' + seq + '-' + Date.now() },
    operationType: 'insert',
    ns: { db: 'shop', coll: 'orders' },
    clusterTime: { getHighBits: () => Math.floor(Date.now() / 1000) },
    documentKey: { _id: 'doc' + seq },
    fullDocument: Object.assign({ sendSms: true, phone: '50000000', name: 'Sara', order: { id: 1234 } }, doc)
  }, over || {});
}

// ---- send paths -------------------------------------------------------------------------------

test('English insert: claimed then sent, test=1 by default, body correct', async () => {
  const env = makeEnv();
  const r = await env.fn(evt({}));
  assert.strictEqual(r.status, 'sent');
  assert.strictEqual(env.requests.length, 1);
  const req = env.requests[0];
  assert.strictEqual(req.url, 'https://www.kwtsms.com/API/send/');
  assert.strictEqual(req.body.test, '1');
  assert.strictEqual(req.body.mobile, '96550000000');
  assert.strictEqual(req.body.message, 'Order 1234 confirmed, Sara');
  assert.strictEqual(req.encodeBodyAsJSON, undefined); // 2026-11-27 06:12 +03: encodeBodyAsJSON lost test=1 on Atlas (job 149 incident)
  const row = [...env.rows.values()][0];
  assert.strictEqual(row.status, 'sent');
  assert.strictEqual(row.msgId, 'abc123');
  assert.strictEqual(row.test, true);
});

test('Arabic template chosen by lang field, Arabic text kept', async () => {
  const env = makeEnv();
  await env.fn(evt({ lang: 'ar', name: '\u0633\u0627\u0631\u0629' }));
  assert.match(env.requests[0].body.message, /^\u062a\u0645 \u062a\u0623\u0643\u064a\u062f \u0637\u0644\u0628\u0643 1234 \u0633\u0627\u0631\u0629$/);
});

test('emoji, hidden chars and HTML are stripped after the fill', async () => {
  const env = makeEnv();
  await env.fn(evt({ name: 'Sa\u200Bra\u200F \uD83D\uDE00<b>x</b>' }));
  assert.strictEqual(env.requests[0].body.message, 'Order 1234 confirmed, Sara x');
});

test('tashkeel is kept and counted by code points; RLM and ZWSP stripped', async () => {
  const { cleanMessage, countSegments } = load0().internals;
  const t = '\u0645\u064E\u0631\u0652\u062D\u064E\u0628\u064B\u0627';
  assert.strictEqual(cleanMessage('\u200F' + t + '\u200B'), t);
  assert.strictEqual(countSegments(t), 1);
  const long = '\u0645\u064E'.repeat(35); // 70 code points
  assert.strictEqual(countSegments(long), 1);
  assert.strictEqual(countSegments(long + '\u064E'), 2); // 71
});

function load0() {
  return load({ values: { get() {} } }, { log() {} });
}

test('segment boundaries: GSM 159/160/161, Unicode 69/70/71, Arabic 134/135', () => {
  const { countSegments } = load0().internals;
  assert.strictEqual(countSegments('a'.repeat(159)), 1);
  assert.strictEqual(countSegments('a'.repeat(160)), 1);
  assert.strictEqual(countSegments('a'.repeat(161)), 2);
  assert.strictEqual(countSegments('a'.repeat(306)), 2);
  assert.strictEqual(countSegments('a'.repeat(307)), 3);
  const ar = '\u0627';
  assert.strictEqual(countSegments(ar.repeat(69)), 1);
  assert.strictEqual(countSegments(ar.repeat(70)), 1);
  assert.strictEqual(countSegments(ar.repeat(71)), 2);
  assert.strictEqual(countSegments(ar.repeat(134)), 2);
  assert.strictEqual(countSegments(ar.repeat(135)), 3);
  // one non-GSM char flips the whole message to Unicode
  assert.strictEqual(countSegments('a'.repeat(70) + '\u2014'), 2);
  assert.strictEqual(countSegments('{'.repeat(80)), 1);
  assert.strictEqual(countSegments('{'.repeat(81)), 2);
  assert.strictEqual(countSegments(''), 0);
});

test('message over 7 pages is skipped locally', async () => {
  const env = makeEnv({ kwtsmsTemplate: '{{name}}' });
  const r = await env.fn(evt({ name: '\u0627'.repeat(470) }));
  assert.strictEqual(r.status, 'skipped');
  assert.strictEqual(env.requests.length, 0);
});

// ---- phone ------------------------------------------------------------------------------------

test('Arabic-Indic and Persian digit phones are normalised', async () => {
  for (const p of ['+\u0669\u0666\u0665 \u0665\u0660\u0660\u0660 \u0660\u0660\u0660\u0660', '\u06F5\u06F0\u06F0\u06F0\u06F0\u06F0\u06F0\u06F0', '00965 5000-0000']) {
    const env = makeEnv();
    const r = await env.fn(evt({ phone: p }));
    assert.strictEqual(r.status, 'sent', p);
    assert.strictEqual(env.requests[0].body.mobile, '96550000000');
  }
});

test('Int32, Long, Double, Decimal128-like phone values', async () => {
  const cases = [
    { _bsontype: 'Int32', value: 50000000 },
    { _bsontype: 'Double', value: 96550000000 },
    { _bsontype: 'Long', toString() { return '96550000000'; } },
    { _bsontype: 'Decimal128', toString() { return '96550000000'; } },
    { _bsontype: 'Decimal128', toString() { return '9.655E+10'; } },
    { $numberDecimal: '96550000000' },
    { $numberLong: '96550000000' },
    96550000000,
    50000000
  ];
  for (const c of cases) {
    const env = makeEnv();
    const r = await env.fn(evt({ phone: c }));
    assert.strictEqual(r.status, 'sent', JSON.stringify(c));
    assert.strictEqual(env.requests[0].body.mobile, '96550000000');
  }
});

test('dotted phone path', async () => {
  const env = makeEnv({ kwtsmsPhoneField: 'customer.contact.mobile' });
  const r = await env.fn(evt({ customer: { contact: { mobile: 50000000 } } }));
  assert.strictEqual(r.status, 'sent');
});

test('bad numbers are skipped with no API call', async () => {
  for (const p of ['abc', '12', '', null, '5000', 'a@b.com', ['5'], 3.5, true, '9655000000012345678']) {
    const env = makeEnv();
    const r = await env.fn(evt({ phone: p }));
    assert.strictEqual(r.status, 'skipped', String(p));
    assert.strictEqual(env.requests.length, 0);
    assert.strictEqual(env.rows.size, 0);
  }
});

test('Kuwait length rule: 9 digits after 965 prefix is invalid, 7 digits is not prefixed', async () => {
  for (const p of ['965500000001', '5000000']) {
    const env = makeEnv();
    const r = await env.fn(evt({ phone: p }));
    assert.strictEqual(r.status, 'skipped', p);
  }
});

test('country code not allowed by default, allowed when listed', async () => {
  let env = makeEnv();
  let r = await env.fn(evt({ phone: '14155550123' }));
  assert.strictEqual(r.status, 'skipped');
  assert.match(env.logs.join('\n'), /country code not allowed/);
  env = makeEnv({ kwtsmsAllowedCountryCodes: '965, 1' });
  r = await env.fn(evt({ phone: '14155550123' }));
  assert.strictEqual(r.status, 'sent');
});

// ---- template ---------------------------------------------------------------------------------

test('missing or empty template field is skipped, never a blank', async () => {
  for (const d of [{ name: undefined }, { name: '' }, { name: '  ' }, { name: null }, { order: {} }]) {
    const env = makeEnv();
    const r = await env.fn(evt(d));
    assert.strictEqual(r.status, 'skipped', JSON.stringify(d));
    assert.strictEqual(env.requests.length, 0);
  }
});

test('prototype paths in a template do not resolve', () => {
  const { fillTemplate } = load0().internals;
  assert.deepStrictEqual(fillTemplate('{{__proto__.x}} {{a.constructor}}', { a: {} }).missing, ['__proto__.x', 'a.constructor']);
});

test('message that is only emoji is skipped as empty', async () => {
  const env = makeEnv({ kwtsmsTemplate: '{{name}}' });
  const r = await env.fn(evt({ name: '\uD83D\uDE00\uD83D\uDE00' }));
  assert.strictEqual(r.status, 'skipped');
  assert.strictEqual(env.requests.length, 0);
});

// ---- dedupe, claim ----------------------------------------------------------------------------

test('duplicate event: second delivery sends nothing', async () => {
  const env = makeEnv();
  const e = evt({});
  await env.fn(e);
  const r = await env.fn(e);
  assert.strictEqual(r.status, 'skipped');
  assert.strictEqual(env.requests.length, 1);
  assert.strictEqual(env.rows.size, 1);
});

test('non-duplicate claim error: nothing is sent', async () => {
  const env = makeEnv();
  env.state.insertError = new Error('connection reset by peer');
  const r = await env.fn(evt({}));
  assert.strictEqual(r.status, 'aborted');
  assert.strictEqual(env.requests.length, 0);
});

test('limits unreadable: nothing is sent', async () => {
  const env = makeEnv();
  env.state.countError = new Error('timeout');
  const r = await env.fn(evt({}));
  assert.strictEqual(r.status, 'skipped');
  assert.strictEqual(env.requests.length, 0);
});

// ---- safety -----------------------------------------------------------------------------------

test('daily cap reached', async () => {
  const env = makeEnv({ kwtsmsDailyCap: 2 });
  assert.strictEqual((await env.fn(evt({ phone: '50000001' }))).status, 'sent');
  assert.strictEqual((await env.fn(evt({ phone: '50000002' }))).status, 'sent');
  const r = await env.fn(evt({ phone: '50000003' }));
  assert.strictEqual(r.status, 'skipped');
  assert.match(env.logs.join('\n'), /daily cap reached/);
  assert.strictEqual(env.requests.length, 2);
});

test('per-number hourly limit', async () => {
  const env = makeEnv({ kwtsmsHourlyPerNumber: 2 });
  await env.fn(evt({}));
  await env.fn(evt({}));
  const r = await env.fn(evt({}));
  assert.strictEqual(r.status, 'skipped');
  assert.strictEqual(env.requests.length, 2);
  assert.strictEqual((await env.fn(evt({ phone: '50000009' }))).status, 'sent');
});

test('kill switch', async () => {
  for (const v of [0, '0', false, 'false', ' OFF ']) {
    const env = makeEnv({ kwtsmsEnabled: v });
    const r = await env.fn(evt({}));
    assert.strictEqual(r.status, 'skipped', String(v));
    assert.strictEqual(env.requests.length, 0);
  }
  const env = makeEnv({ kwtsmsEnabled: '1' });
  assert.strictEqual((await env.fn(evt({}))).status, 'sent');
});

test('event older than 10 minutes is skipped; 9 minutes passes', async () => {
  const sec = (m) => Math.floor(Date.now() / 1000) - m * 60;
  let env = makeEnv();
  let r = await env.fn(evt({}, { clusterTime: { getHighBits: () => sec(11) } }));
  assert.strictEqual(r.status, 'skipped');
  assert.strictEqual(env.requests.length, 0);
  env = makeEnv();
  r = await env.fn(evt({}, { clusterTime: { high: sec(9), low: 1 } }));
  assert.strictEqual(r.status, 'sent');
});

// 2026-11-27 03:00 +03: job 149 live test: the real Atlas clusterTime only answers toJSON().
test('real Atlas clusterTime (toJSON only) is read, so the age check runs', async () => {
  const sec = (m) => Math.floor(Date.now() / 1000) - m * 60;
  const ts = (t) => ({ toJSON: () => ({ $timestamp: { t: t, i: 3 } }) });
  let env = makeEnv();
  let r = await env.fn(evt({}, { clusterTime: ts(sec(11)) }));
  assert.strictEqual(r.status, 'skipped');
  assert.strictEqual(env.requests.length, 0);
  env = makeEnv();
  r = await env.fn(evt({}, { clusterTime: ts(sec(1)) }));
  assert.strictEqual(r.status, 'sent');
});

test('loop guard: events on kwtsms_log never send', async () => {
  const env = makeEnv();
  const r = await env.fn(evt({}, { ns: { db: 'shop', coll: 'kwtsms_log' } }));
  assert.strictEqual(r.status, 'skipped');
  assert.strictEqual(env.requests.length, 0);
});

test('only insert events; no fullDocument; not opted in', async () => {
  let env = makeEnv();
  assert.strictEqual((await env.fn(evt({}, { operationType: 'update' }))).status, 'skipped');
  assert.strictEqual((await env.fn(evt({}, { fullDocument: undefined }))).status, 'skipped');
  assert.strictEqual((await env.fn(evt({ sendSms: undefined }))).status, 'skipped');
  assert.strictEqual((await env.fn(evt({ sendSms: 'true' }))).status, 'skipped');
  assert.strictEqual(env.requests.length, 0);
});

test('old log rows are pruned on some runs', async () => {
  const env = makeEnv();
  env.rows.set('old', { _id: 'old', createdAt: new Date(Date.now() - 31 * 86400000), to: '1' });
  const { shouldPrune } = load0().internals;
  let ran = 0;
  for (let i = 0; i < 400 && env.rows.has('old'); i++) { await env.fn(evt({ phone: String(50000000 + i) })); ran++; }
  assert.ok(!env.rows.has('old'), 'old row should be pruned within a few runs');
  assert.strictEqual(typeof shouldPrune('x'), 'boolean');
});

// ---- test mode --------------------------------------------------------------------------------

test('test mode: unset, "0 ", "1", junk all give test=1; only 0 or "0" is live', async () => {
  for (const v of [undefined, '0 ', ' 0', '1', 1, 'yes', 'false', '', null, '00']) {
    const env = makeEnv({ kwtsmsTestMode: v });
    await env.fn(evt({}));
    assert.strictEqual(env.requests[0].body.test, '1', 'value ' + JSON.stringify(v));
    assert.ok(env.logs.every((l) => l.includes('TEST MODE')), 'every line says TEST MODE: ' + env.logs.join('|'));
  }
  for (const v of ['0', 0]) {
    const env = makeEnv({ kwtsmsTestMode: v });
    await env.fn(evt({}));
    assert.strictEqual(env.requests[0].body.test, '0');
    assert.strictEqual(env.requests[0].body.sender, 'MY-SENDER');
    assert.ok(env.logs.every((l) => !l.includes('TEST MODE')));
    assert.strictEqual([...env.rows.values()][0].test, false);
  }
});

test('live mode without a Sender ID is a config error; test mode falls back to the shared test sender', async () => {
  let env = makeEnv({ kwtsmsTestMode: '0', kwtsmsSenderId: undefined });
  await assert.rejects(env.fn(evt({})), /kwtsmsSenderId/);
  env = makeEnv({ kwtsmsSenderId: undefined });
  await env.fn(evt({}));
  assert.strictEqual(env.requests[0].body.sender, 'KWT-SMS');
});

// 2026-11-29 01:22 +03: account Test mode (answer "test": true) is reported, not shown as delivered (job 167)
test('live mode but the account Test mode is on: row test true, log says queued as a test', async () => {
  const env = makeEnv({ kwtsmsTestMode: '0', kwtsmsSenderId: 'MY-SENDER' }, {
    respond: () => ({ result: 'OK', 'msg-id': 'm1', numbers: 1, 'points-charged': 1, 'balance-after': 99, test: true })
  });
  const r = await env.fn(evt({}));
  assert.strictEqual(r.status, 'sent');
  assert.strictEqual(env.requests[0].body.test, '0');
  assert.strictEqual([...env.rows.values()][0].test, true);
  assert.ok(env.logs.some((l) => /queued as a TEST, not delivered/.test(l)));
});

// ---- API errors and secrecy -------------------------------------------------------------------

test('ERR003 is handled without a throw and recorded', async () => {
  const env = makeEnv({}, { respond: () => ({ result: 'ERROR', code: 'ERR003', description: 'Authentication error' }) });
  const r = await env.fn(evt({}));
  assert.strictEqual(r.status, 'failed');
  assert.strictEqual(r.errorCode, 'ERR003');
  const row = [...env.rows.values()][0];
  assert.strictEqual(row.status, 'failed');
  assert.strictEqual(row.errorCode, 'ERR003');
  assert.match(row.reason, /wrong API username or password/);
});

test('network error and unreadable answer mark the row failed, no throw', async () => {
  let env = makeEnv({}, { respond: () => new Error('socket hang up ' + PASSWORD) });
  let r = await env.fn(evt({}));
  assert.strictEqual(r.status, 'failed');
  env = makeEnv({}, { respond: () => 'not json at all' });
  r = await env.fn(evt({}));
  assert.strictEqual(r.status, 'failed');
});

test('config errors throw, without secrets', async () => {
  for (const [o, re] of [[{ kwtsmsUsername: undefined }, /kwtsmsUsername/], [{ kwtsmsPassword: undefined }, /kwtsmsPassword/], [{ kwtsmsTemplate: undefined }, /kwtsmsTemplate/]]) {
    const env = makeEnv(o);
    await assert.rejects(env.fn(evt({})), (e) => re.test(e.message) && !e.message.includes(PASSWORD));
  }
});

test('the password never appears in any log line or log row', async () => {
  const scenarios = [
    {},
    { respond: () => ({ result: 'ERROR', code: 'ERR003', description: 'x' }) },
    { respond: () => new Error('failed with ' + PASSWORD) }
  ];
  for (const s of scenarios) {
    const env = makeEnv({}, s);
    await env.fn(evt({}));
    await env.fn(evt({ phone: 'bad' }));
    env.state.insertError = new Error('claim broke ' + PASSWORD);
    await env.fn(evt({ phone: '50000077' }));
    const all = env.logs.join('\n') + JSON.stringify([...env.rows.values()]);
    assert.ok(!all.includes(PASSWORD), 'password leaked: ' + all);
    assert.ok(!all.includes('"password"'), 'a request body was logged');
    assert.ok(!all.includes('Order 1234'), 'message text must not be logged');
  }
});

// 2026-11-29 13:10 +03: security #1854 M1: user-typed links or numbers never reach the SMS.
test('user-typed link or number in a field: skipped, nothing sent', async () => {
  for (const name of ['Call 99999999 http://x.co', 'visit x.co', 'me@x.com', 'www.x.com', 'Call 9999 9999 now', 'a'.repeat(61)]) {
    const env = makeEnv();
    const r = await env.fn(evt({ name: name }));
    assert.strictEqual(r.status, 'skipped', name);
    assert.match(r.reason, /template field refused: name/);
    assert.strictEqual(env.requests.length, 0, name);
  }
});

test('plain names, numbers, codes and amounts still send', async () => {
  for (const [name, id] of [['Sara', 1234], ['سارة', '#1048'], ['Al-Noor Clinic', '482913'], ['Sara', '12.500'], ['Sara', '2026-11-29 10:00']]) {
    const env = makeEnv();
    const r = await env.fn(evt({ name: name, order: { id: id } }));
    assert.strictEqual(r.status, 'sent', name + ' ' + id);
  }
});

test('kwtsmsFieldRules: letters and digits rules per field', async () => {
  const rules = { kwtsmsFieldRules: 'name=letters:10, order.id=digits:6' };
  let env = makeEnv(rules);
  assert.strictEqual((await env.fn(evt({ name: 'Sara' }))).status, 'sent');
  for (const doc of [{ name: 'Sara1' }, { name: 'Saraaaaaaaa' }, { order: { id: '12a' } }, { order: { id: 1234567 } }]) {
    env = makeEnv(rules);
    assert.strictEqual((await env.fn(evt(doc))).status, 'skipped', JSON.stringify(doc));
  }
});

// 2026-11-29 13:10 +03: security #1854 L1 + L2.
test('function log masks the phone; unexpected error path redacts the password', async () => {
  const env = makeEnv();
  await env.fn(evt({}));
  const all = env.logs.join('\n');
  assert.ok(all.includes('965XXXX0000'), all);
  assert.ok(!all.includes('96550000000'), all);
  const env2 = makeEnv();
  const bad = evt({});
  Object.defineProperty(bad, 'fullDocument', { get() { throw new Error('broken event ' + PASSWORD); } });
  const r = await env2.fn(bad);
  assert.strictEqual(r.status, 'error');
  assert.ok(env2.logs.join('\n').includes('unexpected error'), env2.logs.join('\n'));
  assert.ok(!env2.logs.join('\n').includes(PASSWORD), env2.logs.join('\n'));
});

// ---- source checks ----------------------------------------------------------------------------

test('source is ASCII only and avoids features the Atlas runtime lacks', () => {
  assert.ok(!/[^\x00-\x7F]/.test(SRC), 'non-ASCII character in source');
  for (const bad of ['BigInt', 'Intl', 'TextEncoder', 'allSettled', '\\p{', '\\P{', 'fetch(', 'require(', 'process.', 'eval(']) {
    assert.ok(!SRC.includes(bad), 'forbidden token in source: ' + bad);
  }
  assert.match(SRC, /const VERSION = '0\.1\.0'/);
});

test('source compiles in strict mode', () => {
  assert.doesNotThrow(() => new vm.Script('"use strict";(function(context,exports,console){' + SRC + '\n})', { filename: SRC_PATH }));
});

test('every file header names TASK job 149 and a +03 date', () => {
  assert.match(SRC.slice(0, 400), /CREATED:\s+2026-\d\d-\d\d \d\d:\d\d \+03/);
  assert.match(SRC.slice(0, 600), /TASK:\s+job 149/);
});
