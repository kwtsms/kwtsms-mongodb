/*
FILE:      tests/worker.test.js
CREATED:   2026-11-27 01:43 +03
TASK:      job 149
AUTHOR:    kwtSMS
WHAT:      Checks the worker adapter: env var names, and that the shared function runs through it.
WHY:       examples/worker.js must stay a thin adapter over src/kwtsms-trigger.js (one source of truth).
USAGE:     node --test tests/*.test.js
DEPENDS:   node:test; no mongodb driver needed (the client is faked).
*/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { envName, buildContext } = require('../examples/worker.js');

test('env names map from Value names', () => {
  assert.strictEqual(envName('kwtsmsTestMode'), 'KWTSMS_TEST_MODE');
  assert.strictEqual(envName('kwtsmsHourlyPerNumber'), 'KWTSMS_HOURLY_PER_NUMBER');
  assert.strictEqual(envName('kwtsmsTemplateAr'), 'KWTSMS_TEMPLATE_AR');
});

test('shared function runs through the worker adapter (test mode, fake driver, fake fetch)', async () => {
  const rows = new Map();
  const client = {
    db: () => ({
      collection: () => ({
        insertOne: async (d) => { rows.set(d._id, d); },
        updateOne: async (q, u) => { Object.assign(rows.get(q._id), u.$set); },
        deleteMany: async () => {},
        countDocuments: async () => 0
      })
    })
  };
  Object.assign(process.env, { KWTSMS_USERNAME: 'u', KWTSMS_PASSWORD: 'p', KWTSMS_TEMPLATE: 'Hi {{name}}' });
  let sent = null;
  const realFetch = global.fetch;
  global.fetch = async (url, init) => { sent = { url, body: JSON.parse(init.body), headers: init.headers }; return { status: 200, text: async () => '{"result":"OK","msg-id":"m1"}' }; };
  try {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'kwtsms-trigger.js'), 'utf8');
    const handler = new Function('context', 'exports', src + '\nreturn exports;')(buildContext(client));
    const r = await handler({
      _id: { _data: 'w1' }, operationType: 'insert', ns: { db: 'd', coll: 'c' },
      clusterTime: { high: Math.floor(Date.now() / 1000) },
      fullDocument: { sendSms: true, phone: '50000000', name: 'Sara' }
    });
    assert.strictEqual(r.status, 'sent');
    assert.strictEqual(sent.body.test, '1');
    assert.strictEqual(sent.body.mobile, '96550000000');
    assert.strictEqual(sent.headers['Content-Type'], 'application/json');
  } finally {
    global.fetch = realFetch;
    for (const k of ['KWTSMS_USERNAME', 'KWTSMS_PASSWORD', 'KWTSMS_TEMPLATE']) delete process.env[k];
  }
});
