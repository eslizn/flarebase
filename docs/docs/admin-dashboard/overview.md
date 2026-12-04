---
sidebar_position: 0
sidebar_label: Overview
slug: /admin-dashboard
---

# Admin Dashboard

FlareBase ships with a built-in Admin Dashboard at `/admin` for local and production environments.

## Access

- Local: `http://localhost:8787/admin`
- Self-hosted: `https://your-domain.com/admin`
- Edge deployment: `https://your-project.flarebase.example/admin`

The dashboard's **Docs** buttons open files in the private FlareBase GitHub repository. Give dashboard operators read access to the repository and have them sign in to that GitHub account before following the links.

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
- Remote/self-hosted: `npm run flarebase -- admin reset-password --url https://your-project.flarebase.example --service-key <service-key>`

Use `--local` when you need to update the admin account stored in your local D1 dev database. Use the remote form when you need to recover a deployed dashboard.

## Local Configuration Editing

Project Info shows **Local configuration editing** and **Access policy**
separately. The first reports whether the CLI's local editor is available;
the second reports whether missing table rules allow or deny requests. Neither
setting identifies a deployment stage.

In a forwarded dev preview, forward only the main Worker port. The browser
sends approved schema, Auth Settings, and email template requests to the same
origin; the proxy forwards them to a loopback-only editor that verifies the
active admin session. See [Schema Editor](/docs/admin-dashboard/schema-editor).

## Features

For the current page-by-page route map, see [Navigation Map](/docs/admin-dashboard/navigation-map).

### Database Management

- **Records**: Table detail pages browse, edit, and import records from the primary database. Only configured app and plugin tables are listed; system tables are managed by dedicated pages.
- **Create Row Drawer**: `+ Add Row` opens a right-side create-record drawer instead of an inline placeholder row, which keeps wider schemas easier to work with.
- **Schema ERD**: A diagram of the configured tables, fields, and foreign-key relationships in the primary database. Pan, zoom, or open a table from the diagram.
- **Rules Test**: Simulate access rule evaluation by selecting a user (or providing custom auth context) and testing read/insert/update/delete/access operations per table.
- **CSV Import**: Import records with column mapping, type inference, and preview.

### Auth & Users

- **Users**: Browse, search, filter, and manage user accounts. Change roles, disable accounts, invalidate sessions.
- **Auth Settings**: In local dev, core auth settings write back to `flarebase.config.ts`. OAuth is editable only when dev was started with a writable private `--env-file`; using only process variables leaves OAuth read-only without exposing its credentials. Deployed dashboards show their instance's runtime settings without credentials. Supply deployed OAuth settings through that deployment; there is no environment switch.

### Storage

- **Files**: Browse R2 buckets, list files, view metadata, and delete objects.
- **Create Buckets**: In dev mode, the storage view can add logical buckets to `flarebase.config.ts` without leaving the dashboard.

### Functions

- **Functions UI**: List all registered functions from config. Execute functions with custom HTTP method, JSON body, headers. View response status, body, and timing.

### Analytics & Monitoring

- **Analytics Overview**: API traffic metrics with range controls, optional `Exclude admin traffic`, category distribution, and top endpoints.
- **Overview Traffic Summary**: The dashboard home auto-selects `1H`, `6H`, or `24H` based on available history so the overview stays compact without a manual range picker.
- **Event Timeline**: Chronological timeline of auth events (signup, signin, signout, password reset) and custom events with type/time/user filtering.
- **Category Analytics**: Dedicated dashboards for Auth, Database, Storage, and Functions metrics.
- **Logs**: Request logs with prefix, level, and path filtering. Live mode with 2-second auto-refresh. Expandable JSON detail view.
- **Live Monitoring**: Active database-live and room WebSocket connections plus channel subscriber counts.

### System

- **API Docs**: Embedded docs surface at `/admin/docs` for fast lookup while you work in the dashboard.
- **Project Info**: Shows whether local configuration editing is available, the access policy, the primary D1 table count, auth settings, storage buckets, and KV and Vectorize bindings.

## Dashboard Sessions

Starting with FlareBase 0.3.6, the browser dashboard never persists admin
access or refresh tokens in `localStorage` or `sessionStorage`. The short-lived
15-minute admin access token exists only in page memory. The rotating refresh token is a
host-only `HttpOnly` cookie. HTTPS uses
`__Host-flarebase-admin-refresh; Secure; Path=/`; plain-HTTP local development
uses the unprefixed name with `Path=/admin/api/auth`. Same-origin deployments
use `SameSite=Strict`, and release mode rejects plain-HTTP cookie auth except on
an explicit CLI-owned `local-development` loopback request. Cloudflare and
self-hosted release runtimes never receive that exception.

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
- Restrict admin access behind HTTPS and IP/network controls when self-hosting.
- Rotate `JWT_ADMIN_SECRET` and `SERVICE_KEY` periodically.
- Confirm browser storage contains no `flarebase_admin_auth` token payload after upgrading.
- For reverse proxies, keep WebSocket upgrade headers enabled.

## Operational Checklist

- [ ] Admin account creation tested
- [ ] `/admin/api/*` endpoints accessible with admin auth
- [ ] Browser access forced to HTTPS in production
- [ ] Backup schedule in place for self-hosted data
