# @flarebase/react-native

业务项目从 `@eslizn/flarebase/react-native` 导入。包同时提供 `import` 和 `require`。

## 职责

React Native 上的不受信任客户端，覆盖认证、表、房间、存储、函数和推送注册。

## 边界

和 `@flarebase/web` 一样不能持有 Service Key。特权调用留在服务端的 `@eslizn/flarebase/admin`。需要 React 18 或更新版本，以及 React Native 0.77 或更新版本。

## 入口

`createClient` 和 `ClientFlareBase`。

## 契约

请求带的是设备上的用户会话。推送使用 FCM 注册令牌，经运行时的注册路由保存。表和存储仍由服务端访问规则决定。

## 失败

服务端拒绝或网络失败时抛出错误，不在设备上假装写入已经成功。
