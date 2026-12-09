---
sidebar_position: 6
title: SDK Layer Matrix
---

# SDK Layer Matrix

Every public entry point is installed through the same [`@eslizn/flarebase` package](/docs/sdks).

| Entry point | Runtime | Role | Workspace source |
| --- | --- | --- | --- |
| `@eslizn/flarebase/core` | Web and Node.js | Low-level HTTP client and types | `packages/sdk/js/packages/core` |
| `@eslizn/flarebase/web` | Browser | User sessions and access rules | `packages/sdk/js/packages/web` |
| `@eslizn/flarebase/react-native` | React Native on Android and iOS | User sessions with native storage adapters | `packages/sdk/react-native` |
| `@eslizn/flarebase/ssr` | Node.js | Cookie-backed user sessions for SSR | `packages/sdk/js/packages/ssr` |
| `@eslizn/flarebase/admin` | Node.js | Privileged operations using a Service Key | `packages/sdk/js/packages/admin` |
| `@eslizn/flarebase/auth-ui-react` | React | Web authentication components | `packages/sdk/js/packages/auth-ui-react` |

## Captcha Runtime Support

Web and React Native have client integrations for Turnstile. To protect function calls, acquire a single-use token for the `function` action and pass it as `captchaToken`. See [Captcha](/docs/authentication/captcha) for platform setup.

## Push Client Support

Web and React Native support device registration, permissions, foreground and opened-app callbacks, and topic subscriptions. Install the Firebase integration for your platform. See [Push Client SDK](/docs/push/client-sdk) for the setup and [Push SDK Support](/docs/push/sdk-support) for Admin SDK operations.
