---
sidebar_position: 0
sidebar_label: Overview
---

import DocCardList from '@theme/DocCardList';

# OAuth

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Sign in with third-party providers. FlareBase supports 14 OAuth providers out of the box.

:::info Provider Setup Required
Before using any OAuth provider, you must register an OAuth application in the provider's developer console and configure the credentials. See the [individual provider guides](#supported-providers) below.
:::

:::tip Captcha Protection
When [CAPTCHA is enabled](/docs/authentication/captcha), OAuth initiation (`GET /auth/oauth/:provider`) is protected by Turnstile. Acquire a token through the SDK's UI adapter and pass it to the OAuth-start helper; the SDK encodes it in the dedicated `captcha_token` parameter. Do not assume headless or URL-only OAuth helpers can display a challenge.
:::

## Configuration

### 1. Enable Providers

Add the providers you want to use in your config:

```typescript
// flarebase.config.ts
export default defineConfig({
  auth: {
    allowedOAuthProviders: ['google', 'github', 'apple', 'discord'],
    allowedRedirectUrls: [
      'https://app.example.com/auth/callback',
      'https://app.example.com/settings/connections/callback',
    ],
  },
});
```

### 2. Set Credentials

Provider credentials live in `flarebase.config.ts` under `auth.oauth`.

```typescript
// flarebase.config.ts
export default defineConfig({
  auth: {
    oauth: {
      google: {
        clientId: 'YOUR_CLIENT_ID',
        clientSecret: 'YOUR_CLIENT_SECRET',
      },
      github: {
        clientId: 'YOUR_CLIENT_ID',
        clientSecret: 'YOUR_CLIENT_SECRET',
      },
    },
  },
});
```

If you do not want literals in source, import the values from your own local secret-loading module when building the config.

### 3. Register Redirect URI

In each provider's developer console, register this redirect URI:

```
https://your-flarebase-url/api/auth/oauth/{provider}/callback
```

Replace `{provider}` with the provider name (e.g., `google`, `github`). For local development:

```
http://localhost:8787/api/auth/oauth/google/callback
```

:::caution Provider callback vs app callback
The URI you register in the provider console is the **FlareBase server callback** such as `http://localhost:8787/api/auth/oauth/google/callback`.

That is different from your browser or mobile app callback such as
`http://localhost:4173/auth/callback` during local development or the claimed
HTTPS link `https://app.example.com/auth/callback` in release, which is passed
from the SDK as `redirectUrl`.
:::

## Common Setup Pitfalls

- Some provider consoles allow `http://localhost/...` for local callbacks, while others require an HTTPS callback even in development. Slack currently needs an HTTPS tunnel.
- Providers often show multiple credential types. FlareBase needs the OAuth client credentials for the provider flow, not unrelated API keys, bearer tokens, user tokens, or installation tokens.
- Some providers do not return a verified email, or do not return email at all. That affects automatic account linking and also explains why local validation harnesses may show `skipped` checks for password, email, or TOTP paths.
- In the JavaScript web SDK, use `redirectUrl` for the app callback.
- Release mode requires a non-empty `auth.allowedRedirectUrls` whenever an app
  redirect is used and accepts only HTTPS destinations within an explicitly
  approved exact URL, origin-wide entry, or path-prefix `*` entry.
- React Native production callbacks must be claimed HTTPS Universal Links or
  Android App Links. FlareBase does not accept custom URL schemes in release.

## Supported Providers

| Provider | Email | Email Verified | PKCE | Setup Guide |
|----------|-------|----------------|------|-------------|
| Google | Yes | Yes | Supported | [Guide](./google) |
| GitHub | Yes | Yes (primary only) | No | [Guide](./github) |
| Apple | Yes | Always | No | [Guide](./apple) |
| Discord | Yes | Yes | No | [Guide](./discord) |
| Microsoft | Yes | Yes | Supported | [Guide](./microsoft) |
| Facebook | Yes | No | No | [Guide](./facebook) |
| Kakao | Yes | Conditional | No | [Guide](./kakao) |
| Naver | Yes | No | No | [Guide](./naver) |
| X (Twitter) | No | No | Required | [Guide](./x) |
| Reddit | No | No | No | [Guide](./reddit) |
| Line | Conditional | No | No | [Guide](./line) |
| Slack | Yes | Always | No | [Guide](./slack) |
| Spotify | Yes | No | No | [Guide](./spotify) |
| Twitch | Yes | Yes | No | [Guide](./twitch) |

### Provider Setup Guides

<DocCardList />

## Usage

:::note App callback setup
Configure the callback for your app using the [OAuth callback guide](/docs/authentication/oauth-callback).
:::

```typescript
// Browser: opens OAuth popup/redirect
client.auth.signInWithOAuth('google');

// With redirect URL
client.auth.signInWithOAuth('github', {
  redirectUrl: 'https://my-app.com/auth/callback',
});
```

## Custom OIDC Providers

Beyond the 14 built-in providers, FlareBase supports any OpenID Connect-compliant identity provider (Okta, Auth0, Azure AD, Keycloak, etc.) via OIDC Federation.

Custom OIDC providers use the `oidc:` prefix (e.g., `oidc:my-provider`) and automatically discover endpoints via `.well-known/openid-configuration`. PKCE is enabled by default for enhanced security.

```typescript
// flarebase.config.ts
export default defineConfig({
  auth: {
    allowedOAuthProviders: [
      'google',           // Built-in provider
      'oidc:okta',        // Custom OIDC provider
      'oidc:azure-ad',    // Another custom OIDC provider
    ],
  },
});
```

Credentials are configured in `flarebase.config.ts`:

```typescript
export default defineConfig({
  auth: {
    oauth: {
      oidc: {
        okta: {
          clientId: 'YOUR_CLIENT_ID',
          clientSecret: 'YOUR_CLIENT_SECRET',
          issuer: 'https://your-org.okta.com',
        },
      },
    },
  },
});
```

| Field | Required | Description |
|-------|----------|-------------|
| `clientId` | Yes | OAuth client ID |
| `clientSecret` | Yes | OAuth client secret |
| `issuer` | Yes | OIDC issuer URL (must serve `/.well-known/openid-configuration`) |
| `scopes` | No | Custom scopes array (default: `['openid', 'email', 'profile']`) |

SDK usage is identical to built-in providers -- use the `oidc:{name}` format for the provider parameter:

```typescript
client.auth.signInWithOAuth('oidc:okta');
```

See [OIDC Federation](../oidc-federation) for full setup guides with Okta, Auth0, Azure AD, and Keycloak.

## Account Linking

If a user signs up with email and later uses OAuth with the same verified email, the accounts are automatically linked. This only happens when the OAuth provider confirms the email is verified.

Signed-in users can also explicitly attach additional OAuth providers to the same account with `client.auth.linkWithOAuth(...)`.

See [Account Linking](../account-linking) for details.

## Field Notes from Local Validation

The built-in js-web browser harness was used to validate provider flows on March 8, 2026. A result such as `passed + skipped` can still be healthy:

- `passed` means the provider login, callback, session creation, and applicable post-login checks completed.
- `skipped` usually means the signed-in provider account did not expose an email-backed or password-capable path, so checks like password bootstrap, email round-trip, or TOTP were intentionally not attempted.
- This is common for providers like X, Kakao, Naver, and some Microsoft account shapes.

## REST API

| Endpoint | Description |
|----------|-------------|
| `GET /auth/oauth/:provider` | Start OAuth flow (redirects to provider) |
| `GET /auth/oauth/:provider/callback` | Handle OAuth callback |
| `POST /auth/oauth/link/:provider` | Link the current account to an OAuth provider (anonymous upgrade or signed-in attach) |
| `GET /auth/oauth/link/:provider/callback` | OAuth link callback |
