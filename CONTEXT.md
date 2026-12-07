# FlareBase

FlareBase 是业务项目可从私有 Git 仓库安装的后端框架，包含运行时和管理端。生产运行时仅支持 Cloudflare Workers；本地开发使用 Wrangler。

## 术语

**业务项目** 通过包管理器安装指定 Git 版本的 FlareBase，并拥有自己的后端配置、数据模型和函数的项目。

**管理端** 用来配置和管理业务项目所运行的 FlareBase 实例的 Web 界面。

**发布标签** 同一私有 Git 仓库中指向预构建安装包的版本标签，供业务项目固定框架版本。
