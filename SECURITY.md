# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability, please report it to: support@kwtsms.com

Do not open a public issue for security vulnerabilities.

## Supported Versions

| Version | Supported |
|---------|-----------|
| 0.1.x   | Yes       |

## Handling credentials

- Keep the kwtSMS API username and password in Atlas Secrets (read through a Secret-linked Value). Never paste them into the function code, a document or a trigger Match Expression.
- The function never logs request bodies or the password.
- Use a dedicated kwtSMS API user for this add-on, and rotate its password if it was ever pasted somewhere it should not be.
