/*
FILE:      examples/worker.js
CREATED:   2026-11-27 01:42 +03
TASK:      job 149
AUTHOR:    kwtSMS
WHAT:      Standalone Node 18 change-stream worker. Watches one collection for inserts and runs the SAME
           function as the Atlas trigger (src/kwtsms-trigger.js) with a small adapter for context, so the
           message rules, limits and dedupe are identical. Saves a resume token after every event.
WHY:       The alternative to Atlas Triggers for Flex clusters (no database triggers), self-hosted MongoDB,
           or anyone leaving Atlas App Services. One source of truth: it loads src/kwtsms-trigger.js, it
           does not copy it.
USAGE:     npm install mongodb          (the only dependency, for this worker only)
           Put MONGODB_URI, KWTSMS_WATCH, KWTSMS_USERNAME, KWTSMS_PASSWORD, KWTSMS_SENDER_ID, KWTSMS_TEMPLATE
           in an env file (chmod 600), never on the command line (shell history), then:
           node --env-file=kwtsms.env examples/worker.js   (Node 20.6+)
           set -a; . ./kwtsms.env; set +a; node examples/worker.js   (Node 18)
           2026-11-29 13:10 +03: env file instead of command-line secrets, security #1854 info note.
           Other Values map to env vars: KWTSMS_<NAME in upper snake>, e.g. KWTSMS_TEST_MODE (default test),
           KWTSMS_ENABLED, KWTSMS_DAILY_CAP, KWTSMS_HOURLY_PER_NUMBER, KWTSMS_ALLOWED_COUNTRY_CODES,
           KWTSMS_PHONE_FIELD, KWTSMS_LANG_FIELD, KWTSMS_TEMPLATE_AR, KWTSMS_OPT_IN_FIELD.
DEPENDS:   Node 18+ (global fetch), the mongodb driver, a replica set or Atlas cluster (change streams).
*/
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'kwtsms-trigger.js'), 'utf8');

// kwtsmsFooBar -> KWTSMS_FOO_BAR
function envName(valueName) {
  return valueName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

function buildContext(client) {
  return {
    values: {
      get(name) {
        const v = process.env[envName(name)];
        return v === undefined ? undefined : v;
      }
    },
    http: {
      // Same shape as Atlas context.http.post: headers are arrays, body.text() returns the JSON text.
      async post(req) {
        const headers = {};
        for (const k of Object.keys(req.headers || {})) headers[k] = [].concat(req.headers[k]).join(', ');
        const r = await fetch(req.url, {
          method: 'POST',
          headers,
          body: req.encodeBodyAsJSON ? JSON.stringify(req.body) : req.body,
          signal: AbortSignal.timeout(15000)
        });
        const text = await r.text();
        return { statusCode: r.status, body: { text: () => text } };
      }
    },
    services: {
      get() {
        return {
          db(name) {
            return {
              collection(coll) {
                const c = client.db(name).collection(coll);
                // Atlas names it count(); the driver names it countDocuments().
                return {
                  insertOne: (d) => c.insertOne(d),
                  updateOne: (q, u) => c.updateOne(q, u),
                  deleteMany: (q) => c.deleteMany(q),
                  count: (q) => c.countDocuments(q)
                };
              }
            };
          }
        };
      }
    }
  };
}

async function main() {
  const { MongoClient } = require('mongodb');
  const uri = process.env.MONGODB_URI;
  const watch = (process.env.KWTSMS_WATCH || '').split('.');
  if (!uri || watch.length < 2) {
    console.error('Set MONGODB_URI and KWTSMS_WATCH=<db>.<collection>');
    process.exit(2);
  }
  const dbName = watch[0];
  const collName = watch.slice(1).join('.');

  const client = new MongoClient(uri);
  await client.connect();
  const context = buildContext(client);
  // Load the shared function the same way Atlas runs it: a body with free `context` and an `exports` to assign.
  const handler = new Function('context', 'exports', SRC + '\nreturn exports;')(context);

  const state = client.db(dbName).collection('kwtsms_worker_state');
  const saved = await state.findOne({ _id: 'resume:' + dbName + '.' + collName });
  const pipeline = [{ $match: { operationType: 'insert', 'fullDocument.sendSms': true } }];
  const options = saved && saved.token ? { resumeAfter: saved.token } : {};
  const stream = client.db(dbName).collection(collName).watch(pipeline, options);
  console.log('[kwtsms-worker] watching ' + dbName + '.' + collName + (saved ? ' (resumed)' : ''));

  const stop = async () => { await stream.close(); await client.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  for await (const ev of stream) {
    try {
      await handler(ev); // never throws for a per-document failure; throws on config errors
    } catch (e) {
      console.error('[kwtsms-worker] ' + e.message);
      process.exit(1);
    }
    // Save the token after the handler: at-most-once is already guaranteed by the claim row.
    await state.updateOne({ _id: 'resume:' + dbName + '.' + collName }, { $set: { token: ev._id, at: new Date() } }, { upsert: true });
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('[kwtsms-worker] ' + e.message); process.exit(1); });
}

module.exports = { envName, buildContext };
