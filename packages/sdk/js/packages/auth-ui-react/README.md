# @flarebase/auth-ui-react

业务项目从 `@eslizn/flarebase/auth-ui-react` 导入组件，样式从 `@eslizn/flarebase/auth-ui-react/styles.css` 引入。

## 职责

基于 `@flarebase/web` 的 React 认证界面。

## 边界

组件运行在浏览器，信任边界和 `web` 相同。它不持有 Service Key，也不实现服务端会话。需要 React 18 或更新版本。

## 入口

`AuthProvider`、`useAuth`、`AuthForm`、`SignIn`、`SignUp`、`SocialButtons`、`MFAChallenge`、`ForgotPassword`、`MagicLink`、`EmailOTP`、`PhoneOTP`。`./styles.css` 是单独的样式入口。

## 契约

这些组件调用页面上的 `web` 客户端。认证是否成功由运行时的 `/api/auth` 决定。

## 失败

运行时拒绝时，组件显示错误消息并保持未登录，不把失败变成已登录状态。
