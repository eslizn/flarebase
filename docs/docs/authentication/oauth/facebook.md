---
sidebar_position: 6
sidebar_label: Facebook
---


# Facebook

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Sign in with Facebook (Meta) accounts using OAuth 2.0.

## 1. Create OAuth App

1. Go to [Meta for Developers](https://developers.facebook.com/).
2. Click **My Apps** > **Create App**.
3. Choose an app type (e.g., **Consumer** or **Business**).
4. Enter your app name and contact email, then click **Create App**.
5. In the app dashboard, find **Facebook Login** and click **Set Up**.
6. Choose **Web** as the platform.
7. Go to **Facebook Login** > **Settings** in the left sidebar.
8. Add your callback URL to **Valid OAuth Redirect URIs** (see below).

## 2. Set Redirect URI

Add your FlareBase callback URL to **Valid OAuth Redirect URIs**:

```
https://your-flarebase-url/api/auth/oauth/facebook/callback
```

:::caution HTTPS Required
Facebook requires HTTPS for redirect URIs in production. For local development, `http://localhost` is allowed.
:::

## 3. Get Credentials

1. Go to **Settings** > **Basic** in your app dashboard.
2. Copy:
   - **App ID** — This is your Client ID.
   - **App Secret** — Click **Show** to reveal it.

## 4. Configure FlareBase

```typescript
// flarebase.config.ts
export default defineConfig({
  auth: {
    allowedOAuthProviders: ['facebook'],
  },
});
```

```typescript
export default defineConfig({
  auth: {
    oauth: {
      facebook: {
        clientId: 'YOUR_APP_ID',
        clientSecret: 'YOUR_APP_SECRET',
      },
    },
  },
});
```

## 5. Usage

:::caution Native callback support
Only `@eslizn/flarebase/web` and `@eslizn/flarebase/react-native` currently complete a bound
app callback. Other native examples below construct the provider start URL
only; do not treat them as a production end-to-end OAuth flow.
:::

```typescript
client.auth.signInWithOAuth('facebook');
```

## Provider Details

| Property | Value |
|----------|-------|
| **Scopes** | `email,public_profile` |
| **PKCE** | No |
| **Email** | Yes |
| **Email verified** | No — Facebook does not provide email verification status |
| **Avatar** | Yes — from `picture.data.url` |
| **Refresh token** | No (returns `expires_in` instead) |

## Notes

- Facebook does not expose whether an email is verified, so FlareBase sets `emailVerified: false`. This means automatic account linking with existing email/password accounts will **not** occur. Users must manually link accounts if needed.
- Your app must be in **Live** mode (not Development mode) for non-test users to sign in. Go to the app dashboard and toggle the mode at the top.
- In Development mode, only users listed as app admins, developers, or testers can sign in.
