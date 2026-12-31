# Changelog

## Unreleased

### Changed
- The list of error codes matches the API documentation: ERR005 and ERR034 are gone.

## 0.1.0 (2026-11-27)

### Added
- One Atlas Function for a database trigger (insert events) that sends an SMS through kwtSMS.
- Message template with `{{field}}` placeholders and dotted paths; optional Arabic template chosen by a language field.
- Phone number handling: Arabic-Indic and Persian digits, Int32, Long, Double and Decimal128 values, Kuwait 8-digit numbers get 965.
- Message cleaning (emoji, hidden characters, HTML) after the template is filled; Arabic text is kept.
- Safety: opt-in per document, kill switch, daily cap, per-number hourly limit, allowed country codes (965 by default), old-event skip, loop guard, field value checks (optional `kwtsmsFieldRules`), masked numbers in log lines.
- Duplicate protection: the event is claimed in `kwtsms_log` before sending (at most once).
- Test mode is on by default and on any unexpected value.
- `examples/otp.md` and `examples/worker.js` (standalone change-stream worker for Flex and self-hosted MongoDB).
- When your kwtSMS account has Test mode on, the log says the message was queued as a test and not delivered.
- README: screenshots from a tested install, Arabic section, and the `kwtsmsServiceName` Value for triggers set up from the Atlas Triggers page.
