<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme-header-dark.png">
  <img alt="kwtSMS + MongoDB Atlas: SMS from an Atlas database trigger" src=".github/assets/readme-header-light.png">
</picture>

# kwtSMS for MongoDB Atlas

Send an SMS from an Atlas database trigger using [kwtSMS](https://www.kwtsms.com). One pasted function, no server.

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License">
  <img src="https://img.shields.io/badge/version-0.1.0-FFA200" alt="Version">
  <img src="https://img.shields.io/badge/status-pre--release-lightgrey" alt="Status">
</p>

---

> **Status and longevity (checked 2026-11-27).** MongoDB has ended Atlas App Services. These parts are **deprecated**: Data API, HTTPS Endpoints, Device Sync, Device SDKs, Auth and User Management, Auth Triggers, Rules and Roles, and Functions called directly from an SDK. **Database Triggers, Scheduled Triggers and the Functions that run inside Triggers are not deprecated**, and this add-on uses only those. MongoDB can change that; the source is the [App Services deprecation page](https://www.mongodb.com/docs/atlas/app-services/deprecation/). If triggers ever go away, use the [standalone worker](#alternative-standalone-worker-flex-and-self-hosted-mongodb), which runs the same code outside Atlas.

> **TEST MODE IS ON BY DEFAULT.** Until you set `kwtsmsTestMode` to exactly `0`, every call is sent to kwtSMS with `test=1`: it is queued, **not delivered**, and the credits stay held until you delete the message from the kwtSMS Sending Queue. Any other value, a typo, a trailing space (`"0 "`) or a missing Value also means test mode. Every log line says `TEST MODE` while it is on.

## What it does

When your app inserts a document that says `sendSms: true`, Atlas runs the function. The function:

1. builds the message from a template with `{{field}}` placeholders (dotted paths such as `order.id`),
2. normalises the phone number (Arabic and Persian digits, `+`, `00`, spaces),
3. cleans the text (emoji, hidden characters, HTML), keeps Arabic,
4. checks the limits, claims the event in `kwtsms_log`, then sends through the [kwtSMS API](https://www.kwtsms.com/api-documentation.html).

It handles **insert events only** in v0.1. Scheduled reminders and update events are planned for a later version.

## Which Atlas cluster can use it

| Cluster | Database triggers | Notes |
|---|---|---|
| Free (M0) | Yes, up to 5 | M0 pauses after inactivity; triggers stop until the cluster is resumed |
| Dedicated (M10 and up) | Yes | |
| Flex | **No** | Use the [standalone worker](#alternative-standalone-worker-flex-and-self-hosted-mongodb) |
| Time-series collections | **No** | Watch a normal collection instead |

Source: [Atlas trigger limitations](https://www.mongodb.com/docs/atlas/atlas-ui/triggers/limitations/). Delivery is at least once, so the function claims every event first (see [Safety](#safety)).

## Before you start

- A kwtSMS account: [www.kwtsms.com](https://www.kwtsms.com), sign up at [www.kwtsms.com/cportal/signup/](https://www.kwtsms.com/cportal/signup/?utm_source=mongodb&utm_medium=readme&utm_campaign=integrations). API access must be on for the account.
- An **API username and password** (not your portal login). Read the [API documentation](https://www.kwtsms.com/api-documentation.html) first if you have not used the API.
- A **Sender ID**. Test mode works with the shared `KWT-SMS`. Live sending needs your own approved Sender ID (a private Transactional Sender ID for OTP).
- Credits, only for live sending.
- If you turned on the API IP whitelist in kwtSMS, calls from Atlas are rejected with `ERR024` unless the Atlas egress IPs are listed. Atlas egress IPs were **not tested** here; the add-on was tested with the whitelist off.
- Atlas role: Project Trigger Manager or higher.

## Install

Screenshots are from a fresh install on an Atlas Free (M0) cluster, tested 2026-11-29.

### 1. Open Triggers

1. In the Atlas sidebar choose **Streaming Data > Triggers**.
2. First time only: click **Get Started**. Under "Select the data source(s) you would like to enable Triggers on" pick your cluster. Pick the **Deployment Region** closest to your cluster (it defaults to Virginia, not to the cluster region). Click **Get Started** again; linking takes about 25 seconds.

   You should see: the Triggers page with an **Add Trigger** button.

   ![Triggers: Get Started with the cluster and the Deployment Region](images/triggers-get-started.png)

### 2. Create the Values

Values and Secrets are not in the main Atlas menu. They live in the hidden App Service that Triggers uses.

1. On the Triggers page click **Linked App Service: Triggers**. It opens the App Services dashboard.
2. In the left sidebar choose **BUILD > Values**.
3. Click **Create a Value** (later it reads **Create New Value**). The steps are "Give Your Value a Name", "Choose a Type" (Value, Secret, Environment) and "Add Content".
4. Create the two **Secrets** first. Type **Secret**, then "Enter value of Secret":

   | Name | Content |
   |---|---|
   | `kwtsmsUsernameSecret` | your kwtSMS API username |
   | `kwtsmsPasswordSecret` | your kwtSMS API password |

5. A function cannot read a Secret directly. Create a **Value** of type **Value**, choose **Link to Secret** and pick the Secret, for each of:

   | Name | Links to |
   |---|---|
   | `kwtsmsUsername` | `kwtsmsUsernameSecret` |
   | `kwtsmsPassword` | `kwtsmsPasswordSecret` |

6. Create these plain Values (type **Value**, **Custom Content** (JSON); a text value is written with quotes, for example `"MY-SENDER"`):

   | Name | Required | Default | Meaning |
   |---|---|---|---|
   | `kwtsmsServiceName` | yes, if not `mongodb-atlas` | `mongodb-atlas` | The **Service Name** of your linked data source. Triggers set up from the Atlas Triggers page name it after the cluster, for example `"Cluster0"`. Find it in the App Services sidebar under **MANAGE > Linked Data Sources**, column **Service Name** |
   | `kwtsmsTemplate` | yes | none | Message text, for example `"Order {{order.id}} confirmed, {{name}}"` |
   | `kwtsmsTemplateAr` | no | uses `kwtsmsTemplate` | Arabic text, used when the document's language field is `ar` |
   | `kwtsmsSenderId` | live only | `KWT-SMS` in test mode | Your approved Sender ID |
   | `kwtsmsTestMode` | no | test mode | Set to `"0"` (or `0`) for live. **Nothing else** switches live on |
   | `kwtsmsEnabled` | no | on | Kill switch: `"0"`, `"false"` or `"off"` stops all sending |
   | `kwtsmsPhoneField` | no | `phone` | Field with the number; dotted path allowed, for example `customer.contact.mobile` |
   | `kwtsmsLangField` | no | `lang` | Field holding `ar` or `en` |
   | `kwtsmsOptInField` | no | `sendSms` | The document must have this field set to `true` |
   | `kwtsmsAllowedCountryCodes` | no | `"965"` | Comma list, for example `"965,966"`; other countries are skipped |
   | `kwtsmsDailyCap` | no | `200` | Maximum messages in any 24 hours, counted in `kwtsms_log` |
   | `kwtsmsHourlyPerNumber` | no | `3` | Maximum messages per number in any hour |
   | `kwtsmsFieldRules` | no | none | Stricter rule per template field, for example `"name=letters:20, code=digits:8"` (kinds: `letters`, `digits`, `text`; the number is the maximum length) |

   Leave `kwtsmsTestMode` out (or `"1"`) for now.

   You should see: all Values listed under BUILD > Values.

   ![A Value linked to a Secret](images/value-link-secret.png)

   ![The Values list](images/values-list.png)

### 3. Add the trigger

1. Back on the Triggers page click **Add Trigger**.
2. Set: **Trigger Type** = Database; **Watch Against** = Collection; **Cluster Name** = your cluster; **Database Name** and **Collection Name** (use "Select or enter" and "Create New Option" if the collection does not exist yet); **Operation Type** = Insert Document; turn **Full Document** on; **Event Type** = Function.
3. Replace the function body with the whole of [`src/kwtsms-trigger.js`](src/kwtsms-trigger.js).
4. Under **Advanced (Optional)** set the **Match Expression** to:

   ```json
   { "fullDocument.sendSms": true }
   ```

   This is the opt-in. Only documents your app marks with `sendSms: true` start the function. **Do not leave the Match Expression empty**: the function also checks the field itself, but an empty expression runs the function for every insert.
5. Give the trigger a name and click **Save**.

   You should see: the trigger listed as ENABLED.

   ![Trigger source: cluster, database, collection, Insert Document, Full Document on](images/trigger-source.png)

   ![The function pasted into the trigger](images/trigger-function.png)

   ![Match Expression](images/trigger-match.png)

   ![The trigger listed as ENABLED](images/trigger-saved.png)

### 4. Test in test mode

1. Insert a document into the watched collection (Data Explorer or your app):

   ```js
   db.orders.insertOne({ phone: "50000000", name: "Sara", order: { id: 1234 }, sendSms: true })
   ```

   Use your own number. Test mode does not deliver, but a typo in `kwtsmsTestMode` is the only thing between a test and a real SMS, so never test with someone else's number.
2. Open the trigger's **Logs**.

   You should see a line like `[kwtsms-mongodb 0.1.0] TEST MODE sent to 965... msg-id=... balance-after=...`.
3. Open the collection `kwtsms_log` in the same database.

   You should see one row with `status: "sent"`, `test: true` and a `msgId`.
4. In the kwtSMS portal open the Sending Queue and **delete the test message** to release the held credits.

   ![Trigger Logs](images/trigger-logs.png)

   ![The kwtsms_log row: status sent, test true, msgId](images/kwtsms-log-row.png)

   If the log says `cannot open data source "mongodb-atlas"`, set the Value `kwtsmsServiceName` (step 2) and insert again.

### 5. Go live

Only after the steps above worked and you approve real sends: set `kwtsmsTestMode` to `"0"` and `kwtsmsSenderId` to your approved Sender ID. Send one real message to your own number first.

## Arabic

Set `kwtsmsTemplateAr` and store `lang: "ar"` in the document (or the field named in `kwtsmsLangField`); the function then uses the Arabic template. Example Value:

```json
"تم تأكيد طلبك رقم {{order.id}} يا {{name}}، شكرا لك."
```

Arabic SMS are sent as Unicode: one SMS page holds 70 characters (67 per page when the message is longer), against 160 English ones. Arabic-Indic and Persian digits in phone numbers and in the text become Latin digits. Tested on 2026-11-29 with an Arabic document in test mode: sent, 1 page.

## Safety

| Protection | How it works |
|---|---|
| Opt-in | Only documents with `sendSms: true` (Match Expression plus a check in the function) |
| Kill switch | `kwtsmsEnabled` = `"0"` stops everything at once |
| Daily cap | `kwtsmsDailyCap` (default 200) per rolling 24 hours, counted in `kwtsms_log` |
| Per-number limit | `kwtsmsHourlyPerNumber` (default 3) per hour |
| Countries | `kwtsmsAllowedCountryCodes`, default `965` only |
| Old events | Events older than 10 minutes are skipped (stops a replay after a resume) |
| Loop guard | Events on `kwtsms_log` itself never send |
| Field values | A template value that looks like a link or e-mail, has text with a long number in it, or is over 60 characters is refused and the document is skipped. Plain numbers, codes, amounts, dates and times pass. `kwtsmsFieldRules` sets a stricter rule per field |
| Duplicates | The event is **claimed first** in `kwtsms_log` (`_id` is the event key). A duplicate delivery sends nothing. Any other claim error also sends nothing. This is **at most once**: a rare failure can lose a message, it will never double-send |
| Test mode | On unless `kwtsmsTestMode` is exactly `0` |
| Secrets | Password in an Atlas Secret; never logged; request bodies and message text are never logged |

The caps are counted before the claim, so a burst of simultaneous events can overshoot by a few messages.

Phone numbers: Arabic-Indic and Persian digits are converted, `+`, `00`, spaces and dashes are removed. A number with 8 digits is treated as a Kuwait local number and gets `965`; any other length must already carry its country code. Int32, Long, Double and Decimal128 values are accepted. Anything else is skipped and logged.

> **Fields typed by your users are untrusted.** If the watched collection is filled by people (sign-ups, orders, contact forms), anyone can type a name like "Call 9xxxxxxx" or a link, and the SMS goes out under your Sender ID on your credits. The function refuses such values (see Field values above). For names, set `kwtsmsFieldRules` to `letters`, for example `"name=letters:20"`.

Messages: if a `{{field}}` is missing or empty the event is **skipped and logged**, never sent as "Dear ,". Text is cleaned after the fill (emoji, hidden characters, HTML removed; Arabic kept; Arabic and Persian digits become Latin). Messages over 7 pages are skipped.

### The `kwtsms_log` collection

One row per attempt, created in the same database as the watched collection: `_id` (event key), `status` (`claimed`, `sent`, `failed`), `test`, `to`, `createdAt`, `updatedAt`, `msgId`, `errorCode`, `reason`. Atlas Functions cannot create indexes, so the function needs none; it deletes rows older than 30 days on about one run in twenty. If you want MongoDB to do it, run once in mongosh:

```js
db.kwtsms_log.createIndex({ createdAt: 1 }, { expireAfterSeconds: 2592000 })
```

## Common errors

| `errorCode` | Reason shown |
|---|---|
| `ERR003` | wrong API username or password |
| `ERR010` / `ERR011` | no credits or not enough credits |
| `ERR008` | the Sender ID is banned |
| `ERR024` | this IP is not on the API IP whitelist |
| `ERR025` | the number is invalid |
| `ERR026` | no route for this country, ask kwtSMS to activate it |
| `ERR028` | the same number was messaged too soon |
| `ERR013` | the send queue is full; the message is **not** retried |
| `NETWORK` | could not reach kwtSMS; not retried |

Log line `queued as a TEST, not delivered`: live mode is on here, but Test mode is on in your kwtSMS account. Turn it off in the account to deliver.

Full list: [API documentation, error codes](https://www.kwtsms.com/api-documentation.html#sec-errors).

## One-time codes

See [`examples/otp.md`](examples/otp.md): your app writes an `otp_requests` document with `sendSms: true`, the trigger sends it, a TTL index expires it, your app verifies it.

## Alternative: standalone worker (Flex and self-hosted MongoDB)

[`examples/worker.js`](examples/worker.js) is a short Node 18 change-stream worker. It loads the same `src/kwtsms-trigger.js`, so the rules, limits and dedupe are identical. Settings come from environment variables (`KWTSMS_USERNAME`, `KWTSMS_PASSWORD`, `KWTSMS_TEMPLATE`, `KWTSMS_TEST_MODE`, and so on; the header of the file lists them). It saves a resume token after every event. After a long stop, events older than 10 minutes are skipped by design.

Keep the settings in an env file (not on the command line, where the password lands in your shell history), readable only by you (`chmod 600 kwtsms.env`):

```bash
npm install mongodb
# kwtsms.env: one per line, for example
# MONGODB_URI="mongodb+srv://..."
# KWTSMS_WATCH="shop.orders"
# KWTSMS_USERNAME="your_api_user"
# KWTSMS_PASSWORD="your_api_password"
# KWTSMS_TEMPLATE="Order {{order.id}} confirmed"
node --env-file=kwtsms.env examples/worker.js                    # Node 20.6 and newer
set -a; . ./kwtsms.env; set +a; node examples/worker.js          # Node 18
```

## Update

1. Read the [CHANGELOG](CHANGELOG.md).
2. Open the trigger, replace the function body with the new `src/kwtsms-trigger.js`, **Save**.
3. Your Values are kept. Check the new version in the Logs: the `[kwtsms-mongodb x.y.z]` prefix, or the `VERSION` constant at the top of the file.

## Uninstall

1. Disable or delete the trigger (Triggers page).
2. Delete the Values and Secrets (App Services dashboard, BUILD > Values).
3. Drop the `kwtsms_log` collection if you do not need the history.
4. Remove `sendSms` from your app code.
5. In the kwtSMS portal, change the API password if it was ever exposed, and delete any queued test messages.

## Development

```bash
npm test      # node --test tests/*.test.js, Node 18+, no dependencies
```

The tests load the function with a fake `context` (http, values and mongodb service). No SMS is ever sent.

## License

MIT. Support: [www.kwtsms.com](https://www.kwtsms.com).
