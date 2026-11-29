# Example: one-time codes (OTP) with the Atlas trigger

There is no OTP helper function in v0.1. Atlas Functions can no longer be called from an app SDK, so a "verify" step would have no entry point. Your app owns the code, the trigger only delivers it.

## Before you use this

- OTP needs a **private Transactional Sender ID** from your kwtSMS account. The shared `KWT-SMS` sender is for tests only.
- Keep test mode on until you have seen the full flow work (see the README).
- The daily cap and the per-number hourly limit also protect this flow. Raise `kwtsmsHourlyPerNumber` only if you really need more than 3 codes per hour per number.

## Values

| Value | Content |
|---|---|
| `kwtsmsTemplate` | `Your verification code is {{code}}` |
| `kwtsmsTemplateAr` | `رمز التحقق الخاص بك هو {{code}}` |

## Trigger

Watch the collection `otp_requests`, insert events, Full Document on, Match Expression `{ "fullDocument.sendSms": true }`.

## Flow

1. Your app generates the code (from a secure random source) and stores only what it needs to check it later. Prefer a hash of the code, and send the plain code only in the field the template uses:

   ```js
   db.otp_requests.insertOne({
     phone: "50000000",            // 8-digit Kuwait local number, or 96550000000
     code: "482913",               // used by the template; delete the field on verify if you like
     codeHash: "<sha256 of code + per-row salt>",
     salt: "<per-row salt>",
     lang: "en",                   // or "ar"
     sendSms: true,                // the opt-in the trigger requires
     createdAt: new Date(),        // used by the TTL index below
     used: false
   })
   ```

2. The trigger sends the SMS and writes a row in `kwtsms_log`. Your app does not wait for it.
3. Expire old requests with a TTL index (run once in mongosh or the Data Explorer):

   ```js
   db.otp_requests.createIndex({ createdAt: 1 }, { expireAfterSeconds: 600 })
   ```

   A code is gone 10 minutes after it was created (the TTL monitor runs about once a minute).
4. The user types the code. Your app finds the request by phone, checks `used` is false, compares the hash, then sets `used: true`. Limit wrong guesses per request in your own code.

## Notes

- Resending a code is a new insert (new document, new event). The hourly limit per number applies.
- `ERR028` (same number too soon) can reject a quick resend; the log row shows it.
- Delete or hash codes you do not need to keep. Anyone who can read `otp_requests` can read unhashed codes.
