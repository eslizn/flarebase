---
sidebar_position: 3
title: Client SDK
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Client SDK

:::caution Alpha
This feature is in **alpha**. APIs and behavior may change without notice. Not recommended for production use.
:::

Push notification setup varies significantly per platform. Select your platform below for the complete integration guide.

All platforms follow the same pattern: **inject a token provider** → **register** → **handle messages**. On Web and React Native, sign-out clears local auth first, then sends the project-scoped cached `deviceId` together with the verified refresh session. The server removes only that user's matching device before revoking the session. A failed combined cleanup is retained or surfaced for retry, and the SDK removes its registration cache only after server confirmation.

<Tabs groupId="push-platform">
<TabItem value="web" label="Web (JS/TS)" default>

## Prerequisites

1. Complete the [Firebase setup](configuration.md) — register a Web app and get your VAPID key.
2. Install FlareBase using the [`@eslizn/flarebase` package](/docs/sdks), then install Firebase:

```bash
npm install firebase
```

## Setup

### 1. Initialize Firebase

```typescript
import { initializeApp } from 'firebase/app';
import { getMessaging, getToken, onMessage } from 'firebase/messaging';

const firebaseApp = initializeApp({
  apiKey: "...",
  authDomain: "...",
  projectId: "my-firebase-project",
  messagingSenderId: "...",
  appId: "...",
});

const messaging = getMessaging(firebaseApp);
```

### 2. Create a Service Worker

Create `firebase-messaging-sw.js` in your public root directory:

```javascript
// public/firebase-messaging-sw.js
importScripts('https://www.gstatic.com/firebasejs/10.12.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "...",
  authDomain: "...",
  projectId: "my-firebase-project",
  messagingSenderId: "...",
  appId: "...",
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  const { title, body } = payload.notification || {};
  self.registration.showNotification(title || 'New notification', {
    body: body || '',
    icon: '/icon.png',
    data: payload.data,
  });
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      if (windowClients.length > 0) {
        windowClients[0].focus();
      } else {
        clients.openWindow('/');
      }
    })
  );
});
```

> The Service Worker must be served from your site's root path (e.g., `https://yoursite.com/firebase-messaging-sw.js`).

### 3. Set Token Provider

```typescript
import { createClient } from '@eslizn/flarebase/web';

const client = createClient('https://my-app.flarebase.example');

client.push.setTokenProvider(async () => {
  const token = await getToken(messaging, {
    vapidKey: 'YOUR_VAPID_KEY',
  });
  return token;
});
```

### 4. Register

```typescript
await client.push.register();

// With metadata
await client.push.register({ metadata: { theme: 'dark' } });
```

## Permission Handling

`register()` automatically requests permission if the user hasn't been asked yet. However, you should check and handle permission status explicitly for a better user experience.

**Check permission status:**

```typescript
const status = client.push.getPermissionStatus();
// 'granted' | 'denied' | 'notDetermined'
```

**Request permission manually (before register):**

```typescript
const result = await client.push.requestPermission();
if (result === 'granted') {
  await client.push.register();
} else {
  // Show a message explaining why notifications are useful
}
```

:::tip Best Practice
Avoid requesting permission on page load. Instead, show a pre-permission prompt (e.g., a banner or button) explaining why notifications are useful, and only call `register()` when the user opts in. Browsers may block the prompt entirely if triggered without a user gesture.
:::

:::warning Permission Denied
If the user has denied permission, `register()` returns silently without throwing an error. The browser will **not** show the permission prompt again — the user must manually re-enable notifications in browser settings. Use `getPermissionStatus()` to detect this and show appropriate UI guidance.
:::

## Handle Messages

**Foreground:**

```typescript
onMessage(messaging, (payload) => {
  console.log('Foreground message:', payload);
});

// Or listen via FlareBase
client.push.onMessage((message) => {
  console.log('Push:', message.title, message.body);
});
```

**Notification Tap:**

```typescript
client.push.onMessageOpenedApp((message) => {
  const chatId = message.data?.chatId;
  if (chatId) {
    window.location.href = `/chat/${chatId}`;
  }
});
```

## Topic Subscription

Web topic subscriptions go through the FlareBase server:

```typescript
await client.push.subscribeTopic('news');
await client.push.unsubscribeTopic('news');
```

## Unregister

```typescript
await client.push.unregister();
```

## Browser Support

Chrome 50+, Firefox 44+, Edge 17+, Safari 16+, Opera 42+

## API Reference

| Method | Description |
|---|---|
| `setTokenProvider(provider)` | Set FCM token acquisition function |
| `register({metadata?})` | Request permission, get token, register |
| `unregister(deviceId?)` | Unregister device |
| `subscribeTopic(topic)` | Subscribe to an FCM topic (server-side) |
| `unsubscribeTopic(topic)` | Unsubscribe from an FCM topic (server-side) |
| `onMessage(callback)` | Listen for foreground messages |
| `onMessageOpenedApp(callback)` | Listen for notification tap events |
| `getPermissionStatus()` | Returns `'granted'`, `'denied'`, or `'notDetermined'` |
| `requestPermission()` | Request notification permission |

</TabItem>
<TabItem value="rn" label="React Native">

## Prerequisites

1. Complete the [Firebase setup](configuration.md) for both iOS and Android.
2. Install Firebase Messaging:

```bash
npm install @react-native-firebase/app @react-native-firebase/messaging
```

3. Follow the [React Native Firebase setup guide](https://rnfirebase.io/) for native configuration.

## Setup

The React Native SDK uses a **provider injection** pattern.

### 1. Set Token Provider

```tsx
import messaging from '@react-native-firebase/messaging';
import { Platform } from 'react-native';

client.push.setTokenProvider(async () => ({
  token: await messaging().getToken(),
  platform: Platform.OS === 'ios' ? 'ios' : 'android',
}));
```

### 2. Set Permission Provider (Optional)

The SDK has built-in permission handling using React Native's `PermissionsAndroid` for Android and auto-grant for iOS (where Firebase handles permission during token acquisition). For more control, you can override with a custom provider:

```tsx
// Optional — override built-in permission handling
client.push.setPermissionProvider({
  getPermissionStatus: async () => {
    const status = await messaging().hasPermission();
    if (status === messaging.AuthorizationStatus.AUTHORIZED) return 'granted';
    if (status === messaging.AuthorizationStatus.DENIED) return 'denied';
    return 'not-determined';
  },
  requestPermission: async () => {
    const status = await messaging().requestPermission();
    return status === messaging.AuthorizationStatus.AUTHORIZED ? 'granted' : 'denied';
  },
});
```

### 3. Set Topic Provider

```tsx
client.push.setTopicProvider({
  subscribeTopic: (topic) => messaging().subscribeToTopic(topic),
  unsubscribeTopic: (topic) => messaging().unsubscribeFromTopic(topic),
});
```

### 4. Register

```tsx
await client.push.register();
```

## Permission Handling

`register()` automatically requests permission before acquiring the token. On Android 13+, the SDK uses React Native's built-in `PermissionsAndroid` API. On iOS, Firebase handles permission during token acquisition. For explicit control, you can check and request manually:

**Check permission status:**

```tsx
const status = await client.push.getPermissionStatus();
// 'granted' | 'denied' | 'not-determined' | 'provisional'
```

**Request and register:**

```tsx
const status = await client.push.getPermissionStatus();

if (status === 'not-determined') {
  const result = await client.push.requestPermission();
  if (result === 'granted') {
    await client.push.register();
  } else {
    // Guide user to enable in settings
  }
} else if (status === 'granted') {
  await client.push.register();
} else {
  // 'denied' — show settings guidance
}
```

:::tip
`setPermissionProvider()` is optional. Without it, the SDK uses built-in defaults: `PermissionsAndroid` for Android 13+ and auto-grant for iOS. Use a custom provider when you need Firebase-specific status values like `'provisional'`.
:::

## Handle Messages

**Foreground:**

```tsx
useEffect(() => {
  const unsubFirebase = messaging().onMessage(async (remoteMessage) => {
    client.push._dispatchForegroundMessage({
      title: remoteMessage.notification?.title,
      body: remoteMessage.notification?.body,
      data: remoteMessage.data,
    });
  });

  const unsubFlareBase = client.push.onMessage((message) => {
    console.log('Push received:', message.title);
  });

  return () => { unsubFirebase(); unsubFlareBase(); };
}, []);
```

**Notification Tap:**

```tsx
useEffect(() => {
  messaging().onNotificationOpenedApp((remoteMessage) => {
    client.push._dispatchOpenedAppMessage({
      title: remoteMessage.notification?.title,
      body: remoteMessage.notification?.body,
      data: remoteMessage.data,
    });
  });

  const unsub = client.push.onMessageOpenedApp((message) => {
    const chatId = message.data?.chatId;
    if (chatId) navigation.navigate('Chat', { chatId });
  });

  // Check if app was opened from killed state
  messaging().getInitialNotification().then((remoteMessage) => {
    if (remoteMessage) {
      client.push._dispatchOpenedAppMessage({
        title: remoteMessage.notification?.title,
        body: remoteMessage.notification?.body,
        data: remoteMessage.data,
      });
    }
  });

  return unsub;
}, []);
```

**Background Handler (Headless):**

```tsx
// index.js (before AppRegistry.registerComponent)
messaging().setBackgroundMessageHandler(async (remoteMessage) => {
  console.log('Background message:', remoteMessage.messageId);
});
```

## Topic Subscription

```tsx
await client.push.subscribeTopic('news');
await client.push.unsubscribeTopic('news');
```

## Unregister

```tsx
await client.push.unregister();
```

## iOS Notes

- **APNs Key required** -- Upload your APNs key (`.p8`) to the Firebase Console. See [Configuration](configuration.md).

## API Reference

| Method | Description |
|---|---|
| `setTokenProvider(provider)` | Inject native FCM token provider |
| `setPermissionProvider(provider)` | Inject permission check/request handlers |
| `setTopicProvider(provider)` | Inject topic subscribe/unsubscribe handlers |
| `register({metadata?})` | Register device |
| `unregister(deviceId?)` | Unregister device |
| `onMessage(callback)` | Listen for foreground messages |
| `onMessageOpenedApp(callback)` | Listen for notification tap events |
| `subscribeTopic(topic)` | Subscribe to an FCM topic |
| `unsubscribeTopic(topic)` | Unsubscribe from an FCM topic |
| `_dispatchForegroundMessage(msg)` | Bridge native foreground messages to SDK |
| `_dispatchOpenedAppMessage(msg)` | Bridge native notification taps to SDK |

</TabItem>
</Tabs>
