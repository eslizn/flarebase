---
sidebar_position: 1
---


# Email & Password

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Built-in email/password authentication with no MAU charges.

:::tip Captcha Protection
When [CAPTCHA is enabled](/docs/authentication/captcha), **Sign Up**, **Sign In**, and **Password Reset** are protected by Cloudflare Turnstile. Supported UI runtimes acquire tokens through their browser or hosted-WebView adapter; headless runtimes and custom UI must pass a token explicitly.
:::

## Sign Up

```typescript
const { user, accessToken, refreshToken } = await client.auth.signUp({
  email: 'user@example.com',
  password: 'securePassword123',
  data: {
    displayName: 'Jane Doe',
    avatarUrl: 'https://example.com/avatar.jpg',
  },
});
```

## Sign In

```typescript
import { isAuthResult, isMfaRequired } from '@eslizn/flarebase/web';

const signInResult = await client.auth.signIn({
  email: 'user@example.com',
  password: 'securePassword123',
});

if (isMfaRequired(signInResult)) {
  console.log('Complete MFA with one of:', signInResult.factors);
} else if (isAuthResult(signInResult)) {
  const { user, accessToken, refreshToken } = signInResult;
  console.log(user.email, accessToken, refreshToken);
}
```

## Sign Out

```typescript
await client.auth.signOut();
```

## Auth State Listener

React to authentication state changes:

```typescript
client.auth.onAuthStateChange((event, user) => {
  if (event === 'SIGNED_IN') {
    console.log('User signed in:', user.email);
  } else if (event === 'SIGNED_OUT') {
    console.log('User signed out');
  } else if (event === 'TOKEN_REFRESHED') {
    console.log('Token refreshed');
  }
});
```

## Current User

```typescript
const user = client.auth.currentUser;
// { id, email, displayName, avatarUrl, role, isAnonymous, ... }
```

## Update Profile

```typescript
await client.auth.updateProfile({
  displayName: 'New Name',
  avatarUrl: 'https://example.com/new-avatar.jpg',
  emailVisibility: 'public',  // 'public' | 'private'
});
```

## Change Password

Change the password for the currently signed-in user. Requires the current password for verification. All existing sessions are revoked and new tokens are issued.

```typescript
const { user, accessToken, refreshToken } = await client.auth.changePassword({
  currentPassword: 'oldPassword123',
  newPassword: 'newSecurePassword456',
});
```

:::info Session Revocation
After a successful password change, **all existing sessions are revoked** (other devices are signed out). The SDK automatically updates its stored tokens with the new ones returned in the response.
:::

**Requirements:**
- New password must meet [password policy](/docs/authentication/password-policy) requirements (default: at least **8 characters**)
- Current password must be correct
- User must be signed in with email/password (OAuth-only and anonymous accounts cannot use this method)

**Error Responses:**

| Status | Condition |
|--------|-----------|
| 400 | Missing `currentPassword` or `newPassword`, or new password shorter than 8 characters |
| 401 | Not authenticated, or current password is incorrect |
| 403 | Account is OAuth-only or anonymous (no password set) |

## Email Verification

After sign-up, a verification email is sent. The token expires in **24 hours**.

```typescript
await client.auth.verifyEmail(token);
```

## Password Reset

### Request Reset Email

Send a password reset email. The token expires in **1 hour**.

```typescript
await client.auth.requestPasswordReset('user@example.com', {
  redirectUrl: `${window.location.origin}/auth/reset-password`,
  state: 'billing',
});
```

On the Web SDK, `requestPasswordReset()` also accepts `redirectUrl` plus
optional `state`. The clicked email link includes these values in its URL
fragment:

- `token`
- `type=password-reset`
- `state` if provided

If you do not pass a request-specific redirect, FlareBase falls back to `email.resetUrl`.

In release, a request-specific redirect requires a non-empty
`auth.allowedRedirectUrls`, must use HTTPS, and must match an explicitly
approved URL, origin-wide entry, or path-prefix `*` entry.

### Reset Password with Token

```typescript
await client.auth.resetPassword(token, 'newSecurePassword456');
```

## Token Management

FlareBase SDKs handle token refresh automatically:

- **Access Token** — Short-lived (15 min default), sent with every request
- **Refresh Token** — Long-lived (28 days default), used to get new access tokens
- **Auto-refresh** — SDK automatically refreshes expired access tokens
- **Tab sync** — Browser SDK uses BroadcastChannel to prevent multiple tabs from refreshing simultaneously
