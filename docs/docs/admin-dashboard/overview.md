---
sidebar_position: 0
sidebar_label: Overview
slug: /admin-dashboard
---

# Admin Dashboard

FlareBase ships with a built-in Admin Dashboard at `/admin` for local and production environments.

## Access

- Local: `http://localhost:8787/admin`
- Edge deployment: `https://your-project.flarebase.example/admin`

The dashboard's **Docs** buttons open documentation in the [FlareBase GitHub repository](https://github.com/eslizn/flarebase).

## First Login

1. Follow the [Quickstart](/docs/getting-started/quickstart) and start FlareBase with `npm run dev -- --env-file .env.local`. Add `--open` if you want the browser to open automatically.
2. Create the first admin account.
3. Sign in and verify tables/users/storage views.

When the local runtime is started by `flarebase dev`, the login screen can create the first admin directly in the browser. Deployed instances use the CLI to bootstrap the first admin, even when their access policy is not set to `release: true`:

```bash
npm run flarebase -- admin bootstrap --url https://your-project.flarebase.example --service-key <service-key>
```

Admin password recovery is handled through the CLI, not by email.

- First admin bootstrap: `npm run flarebase -- admin bootstrap --url https://your-project.flarebase.example --service-key <service-key>`
- Local dev: `npm run flarebase -- admin reset-password --local`
- Cloudflare: `npm run flarebase -- admin reset-password --url https://your-project.flarebase.example --service-key <service-key>`

Use `--local` when you need to update the admin account stored in your local D1 dev database. Use the remote form when you need to recover a deployed dashboard.

## Runtime Settings vs Code-First Topology

FlareBase splits project configuration into two clear layers:

1. **Runtime Settings (always editable in Dashboard and CLI)**: Stored in primary D1 (`_runtime_settings`, with secrets AES-GCM encrypted using `JWT_ADMIN_SECRET`). Editable across both local development and deployed workers:
   - **Auth Settings** (`/admin/auth/settings`): Email/Password, Anonymous, Phone Auth (SMS OTP), Magic Link, Email OTP, MFA (TOTP), Password Policy, Passkeys, Session TTLs/limits, Allowed Redirect URLs, OAuth provider client IDs/secrets, and WeChat Mini Program (`wechat-mp`).
   - **Email Templates** (`/admin/auth/email-templates`): Multilingual verification, password reset, magic link, email OTP, and email change subjects/templates.
   - **Runtime Integrations** (`/admin/settings`): Email provider (`resend`, `sendgrid`, `mailgun`, `ses`, `cloudflare`), Push (FCM project ID & service account JSON), SMS (`twilio`, `messagebird`, `vonage`), and CAPTCHA (Cloudflare Turnstile).
   - Or manage these via CLI with `flarebase settings get|set|reset`.

2. **Code-First Topology (read-only in Dashboard)**: Defined in `flarebase.config.ts`, `./functions`, and Wrangler bindings, and applied via `flarebase dev` or `flarebase deploy`:
   - Database tables, column schemas, indexes, FTS5, and access rules
   - Storage buckets
   - HTTP/trigger/scheduled functions and Actors/Rooms
   - Rate limits, KV/Vectorize bindings, Service Keys, CORS, and `release` policy

Project Info shows the **Access policy** (`Deny by default` when `release: true`, or `Allow by default`), which controls whether missing table rules allow or deny requests and does not identify a deployment stage.

## Features

For the current page-by-page route map, see [Navigation Map](/docs/admin-dashboard/navigation-map).

### Database Management

- **Records**: Table detail pages browse, edit, and import records from the primary database. Only configured app and plugin tables are listed; system tables are managed by dedicated pages.
- **Create Row Drawer**: `+ Add Row` opens a right-side create-record drawer instead of an inline placeholder row, which keeps wider schemas easier to work with.
- **Schema Inspection & ERD**: Inspect table columns, indexes, FTS5 configuration, and view the interactive ERD diagram of primary database relationships. Schema changes are authored in `flarebase.config.ts`. See [Schema Inspection & Code-First Schemas](/docs/admin-dashboard/schema-editor).
- **Rules Test**: Simulate access rule evaluation by selecting a user (or providing custom auth context) and testing read/insert/update/delete/access operations per table.
- **CSV Import**: Import records with column mapping, type inference, and preview.

### Auth & Users

- **Users**: Browse, search, filter, and manage user accounts. Change roles, disable accounts, invalidate sessions.
- **Auth Settings**: Configure auth toggles, session TTLs, redirect URLs, password policy, passkeys, OAuth providers, and WeChat Mini Program credentials across all environments. Secrets are stored encrypted in D1 and never echoed back in read responses.
- **Email Templates**: Edit and preview localized auth email subjects and HTML templates at runtime, or reset back to `flarebase.config.ts` defaults.

### Storage

- **Files**: Browse R2 buckets, list files, upload/download objects, view metadata, and delete objects. Buckets themselves are declared in `flarebase.config.ts`.

### Functions

- **Functions UI**: List all functions discovered from `./functions` and plugins at runtime. Execute HTTP functions with custom method, JSON body, and headers, and view response status, body, and timing.

### Analytics & Monitoring

- **Analytics Overview**: API traffic metrics with range controls, optional `Exclude admin traffic`, category distribution, and top endpoints.
- **Overview Traffic Summary**: The dashboard home auto-selects `1H`, `6H`, or `24H` based on available history so the overview stays compact without a manual range picker.
- **Event Timeline**: Chronological timeline of auth events (signup, signin, signout, password reset) and custom events with type/time/user filtering.
- **Category Analytics**: Dedicated dashboards for Auth, Database, Storage, and Functions metrics.
- **Logs**: Request logs with prefix, level, and path filtering. Live mode with 2-second auto-refresh. Expandable JSON detail view.
- **Live Monitoring**: Active database-live and room WebSocket connections plus channel subscriber counts.

### System

- **API Docs**: Embedded docs surface at `/admin/docs` for fast lookup while you work in the dashboard.
- **Project Info**: Shows access policy, primary D1 table count, auth summary, storage buckets, rate limits, KV/Vectorize bindings, **Runtime Integrations** cards (Email, Push FCM, SMS, CAPTCHA), and **Admin Accounts** management.

## Dashboard Sessions

Starting with FlareBase 0.3.6, the browser dashboard never persists admin
access or refresh tokens in `localStorage` or `sessionStorage`. The short-lived
15-minute admin access token exists only in page memory. The rotating refresh token is a
host-only `HttpOnly` cookie. HTTPS uses
`__Host-flarebase-admin-refresh; Secure; Path=/`; plain-HTTP local development
uses the unprefixed name with `Path=/admin/api/auth`. Same-origin deployments
use `SameSite=Strict`, and release mode rejects plain-HTTP cookie auth except on
an explicit CLI-owned `local-development` loopback request. Cloudflare production deployments never receive that exception.

Secure deployments expire but never read or migrate the predecessor
`__Secure-` and unprefixed path-scoped cookies. Users with one of those older
cookies must sign in again; this avoids silently promoting a less strictly
scoped credential.

The dashboard explicitly negotiates this transport with
`X-FlareBase-Auth-Transport: cookie` and credentialed requests. The server does
not treat the ambient cookie alone as authorization. Login, refresh, setup, and
logout also require a verifiable browser `Origin`, and logout revokes the
backing `_admin_sessions` row before expiring the cookie.

New access and refresh JWTs carry the same server-side session ID and distinct
nonces. Protected admin routes verify that session row on every admin access,
so logout and password reset invalidate the in-memory access token immediately
instead of waiting for its expiry. Pre-0.3.6 access JWTs without a session ID
remain accepted only for their original lifetime during a rolling upgrade.

If a pre-0.3.6 dashboard session is found during upgrade, the old browser
storage entry is removed immediately and its refresh token may be exchanged
once for the HttpOnly cookie. New `_admin_sessions` rows store only a prefixed
SHA-256 token digest. A valid legacy plaintext row is rewritten to the digest
during its next refresh, so existing sessions migrate without a forced global
sign-out.

Refresh and logout operations are serialized across tabs with the browser Web
Locks API, with a token-free localStorage lease as the compatibility fallback.
Each cookie-mutating session request has a bounded timeout and is aborted on a
same-tab logout, so an unresponsive login, setup, or refresh cannot retain the
lock indefinitely. Refresh rotation itself is an atomic compare-and-swap on
the current session credential; concurrent refresh and logout requests cannot
resurrect a revoked admin session.
The dashboard also shares only a non-secret admin-ID marker across tabs. If one
tab changes the shared cookie to a different admin, other tabs immediately
discard their old in-memory access state and verify the new principal with the
server; bearer tokens are never copied through browser storage.
If logout cannot reach the server, the dashboard persists only a non-secret
pending-logout marker. Reload then stays signed out and retries revocation
before any cookie restore or new login, so an offline logout cannot silently
reopen the old admin session.

Non-browser and generated SDK clients keep the legacy body transport for
compatibility: login and refresh continue to return a refresh token unless the
cookie transport header was explicitly supplied.

### Separately hosted dashboards

Prefer serving `/admin` and the Worker from the same origin. If the dashboard
must use a different site, all of the following are required:

- HTTPS for both dashboard and API (or an explicitly trusted TLS proxy)
- the dashboard's exact origin in `cors.origin`
- `cors.credentials: true`
- browser requests with credentials and the custom transport header

Cross-site admin cookies use `SameSite=None; Secure`. Wildcard CORS origins,
missing origins, disabled CORS credentials, and cross-site plain HTTP are
rejected. Browser third-party-cookie policies can still block this topology,
so a same-origin dashboard remains the reliable deployment model.

Development mode does not trust every localhost port. If the standalone Vite
dashboard is run on a different port from the Worker, add that exact
`http://localhost:<port>` origin to `cors.origin`; an arbitrary loopback page
cannot use the ambient admin cookie.

## Security Notes

- Do not expose `SERVICE_KEY` in browser code.
- Rotate `JWT_ADMIN_SECRET` and `SERVICE_KEY` periodically.
- Confirm browser storage contains no `flarebase_admin_auth` token payload after upgrading.
- For reverse proxies, keep WebSocket upgrade headers enabled.

## Operational Checklist

- [ ] Admin account creation tested
- [ ] `/admin/api/*` endpoints accessible with admin auth
- [ ] Browser access forced to HTTPS in production
- [ ] Cloudflare resource recovery plan in place
