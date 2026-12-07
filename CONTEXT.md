# FlareBase

FlareBase 是通过公共 GitHub 版本标签交付的后端框架，包含运行时和管理端。框架 CLI 的生产部署目标是 Cloudflare Workers；本地开发使用 Wrangler。业务项目可自行打包到独立的 workerd 进程，示例不构成新的 CLI 部署目标。

## 术语

**业务项目** 通过包管理器安装指定 Git 版本的 FlareBase，并拥有自己的后端配置、数据模型和函数的项目。

**管理端** 用来配置和管理业务项目所运行的 FlareBase 实例的 Web 界面。

**发布标签** 指向预构建安装包的 Git 标签，供业务项目通过 HTTPS 固定框架版本；源码分支不是安装包。
