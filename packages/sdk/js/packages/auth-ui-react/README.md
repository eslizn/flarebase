<p align="center">
  <a href="https://github.com/eslizn/flarebase">
    <img src="https://raw.githubusercontent.com/flarebase/flarebase/main/docs/static/img/logo-icon.svg" alt="FlareBase Logo" width="72" />
  </a>
</p>

<h1 align="center">@flarebase/auth-ui-react</h1>

<p align="center">
  <b>Pre-built React authentication UI for FlareBase</b><br>
  Drop in a provider, forms, and auth helpers on top of the FlareBase web client
</p>

<p align="center">
  <a href="https://github.com/eslizn/flarebase/blob/master/README.md"><img src="https://img.shields.io/npm/v/%40flarebase%2Fauth-ui-react?color=brightgreen" alt="npm"></a>&nbsp;
  <a href="../../../../../docs/docs/authentication/overview.mdx"><img src="https://img.shields.io/badge/docs-auth-blue" alt="Docs"></a>&nbsp;
  <a href="https://github.com/eslizn/flarebase/blob/master/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

<p align="center">
  React · Vite · Next.js · SPA auth flows · Email/password · OAuth · MFA
</p>

<p align="center">
  <a href="../../../../../docs/docs/authentication/overview.mdx"><b>Authentication</b></a> ·
  <a href="../../../../../docs/docs/authentication/email-password.md"><b>Email/Password</b></a> ·
  <a href="../../../../../docs/docs/authentication/magic-link.md"><b>Magic Link</b></a> ·
  <a href="../../../../../docs/docs/authentication/mfa.md"><b>MFA</b></a> ·
  <a href="../../../../../docs/docs/sdks/nextjs.md"><b>Next.js Guide</b></a>
</p>

---

`@flarebase/auth-ui-react` adds ready-to-use React auth components on top of [`@flarebase/web`](https://github.com/eslizn/flarebase/blob/master/README.md).

It is a good fit when you want:

- a working sign-in and sign-up UI quickly
- OAuth, magic link, OTP, and MFA flows without rebuilding every screen
- a headless-first component set that still ships a default stylesheet
- a simple auth context and `useAuth()` hook for the current user

This package is for React in browser-oriented apps. It is not the admin SDK, and it is not a React Native package.

FlareBase is the open-source edge-native BaaS that runs on Edge, Docker, and Node.js.

This package is one part of the wider FlareBase platform. For the full platform, CLI, Admin Dashboard, server runtime, docs, and all public SDKs, see the main repository: [flarebase/flarebase](https://github.com/eslizn/flarebase).

> Beta: the package is already usable, but some APIs and components may still evolve before general availability.

## Documentation Map

- [Authentication Overview](../../../../../docs/docs/authentication/overview.mdx)
  Core auth concepts and flow selection
- [Email/Password](../../../../../docs/docs/authentication/email-password.md)
  Standard credential sign-in flows
- [Magic Link](../../../../../docs/docs/authentication/magic-link.md)
  Passwordless email flows
- [Email OTP](../../../../../docs/docs/authentication/email-otp.md)
  One-time code flows
- [MFA](../../../../../docs/docs/authentication/mfa.md)
  Multi-factor authentication setup and verification
- [Next.js Integration](../../../../../docs/docs/sdks/nextjs.md)
  Example integration in a full React framework

## For AI Coding Assistants

This package ships with an `llms.txt` file for AI-assisted React auth integration.

You can find it:

- after install: `node_modules/@flarebase/auth-ui-react/llms.txt`
- in the repository: [llms.txt](https://github.com/eslizn/flarebase/blob/master/packages/sdk/js/packages/auth-ui-react/llms.txt)

Use it when you want an agent to:

- wrap the app with `AuthProvider` correctly
- pair this package with `@flarebase/web` instead of `admin` or `ssr`
- choose between `AuthForm`, individual components, and `useAuth()`
- avoid guessing config field names or default views

## Installation

```bash
npm install # after declaring the pinned FlareBase Git dependencynd React DOM.

## Quick Start

```tsx
import { createClient } from 'flarebase/web';
import { AuthProvider, AuthForm } from 'flarebase/auth-ui-react';
import '@flarebase/auth-ui-react/styles.css';

const client = createClient('https://your-project.flarebase.example');

export function LoginScreen() {
  return (
    <AuthProvider
      client={client}
      config={{
        providers: ['google', 'github'],
        magicLinkEnabled: true,
      }}
    >
      <AuthForm onSuccess={() => window.location.assign('/dashboard')} />
    </AuthProvider>
  );
}
```

## Core Building Blocks

| Export | Use it for |
| --- | --- |
| `AuthProvider` | Provide the FlareBase web client and shared UI config |
| `AuthForm` | A full auth flow wrapper that switches between common views |
| `SignIn`, `SignUp` | Individual credential screens |
| `SocialButtons` | OAuth provider buttons |
| `MagicLink`, `EmailOTP`, `PhoneOTP` | Alternative sign-in flows |
| `ForgotPassword`, `MFAChallenge` | Recovery and multi-factor flows |
| `useAuth()` | Read the current user, loading state, and sign out |
| `useAuthContext()` | Access the raw provider context when building custom UI |

## Auth Context

If you want your own UI while still using the provided auth state hook:

```tsx
import { useAuth } from 'flarebase/auth-ui-react';

function HeaderActions() {
  const { user, loading, signOut } = useAuth();

  if (loading) return <span>Loading...</span>;
  if (!user) return <a href="/login">Sign in</a>;

  return (
    <button onClick={() => void signOut()}>
      Sign out {user.displayName ?? user.email}
    </button>
  );
}
```

## Configuration

`AuthProvider` accepts a `config` object for common flow choices:

- `providers`
- `defaultView`
- `showForgotPassword`
- `showToggle`
- `oauthRedirectUrl`
- `magicLinkEnabled`
- `emailOtpEnabled`
- `phoneOtpEnabled`
- `classPrefix`
- `localization`

The default `classPrefix` is `eb-auth`.

## Styling

You have two good options:

1. import the default stylesheet:

```tsx
import '@flarebase/auth-ui-react/styles.css';
```

2. keep the components headless-first and target the generated CSS classes using your own design system

The generated classes use the configured prefix, so the default form class names look like `eb-auth-form`, `eb-auth-button`, and `eb-auth-error`.

## Choose The Right Package

| Package | Use it for |
| --- | --- |
| `@flarebase/web` | The underlying browser SDK and auth client |
| `@flarebase/auth-ui-react` | Pre-built React auth components on top of the web SDK |
| `@flarebase/ssr` | Cookie-based server-side auth handling |
| `@flarebase/admin` | Trusted server-side admin tasks |

## License

MIT
