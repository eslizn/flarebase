# Security Policy

## Reporting a Vulnerability

Report vulnerabilities privately to a maintainer of the FlareBase repository. Include the affected version, reproduction steps, and the observed impact. Use a private channel for any information that could expose credentials or create a reproducible exploit.

## Security Best Practices for Deployment

- Set `release: true` in `flarebase.config.ts` for production so missing table and storage rules deny access. Hosted builds never return email/SMS delivery credentials as a debugging convenience, independent of this setting.
- Configure a proper email/SMS provider in production. Without one, authentication flows may silently skip sending verification emails or SMS.
- Use strong, unique values for `JWT_USER_SECRET`, `JWT_ADMIN_SECRET`, and other secret environment variables.
- Enable access rules to restrict database operations to authorized users.
- Review and restrict CORS origins in your configuration before deploying publicly.
