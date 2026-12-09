export type HomeCopy = {
  pageTitle: string;
  description: string;
  badge: string;
  heroTitleLine1: string;
  heroTitleLine2: string;
  heroTaglineLine1: string;
  heroTaglineLine2: string;
  devCommand: string;
  deployCommand: string;
  getStarted: string;
  whyFlarebase: string;
  deploymentGuide: string;
  chooseYourPath: string;
  chooseYourPathSubtitle: string;
  openDocs: string;
  onePrimaryDatabase: string;
  onePrimarySubtitle: string;
  sharedCatalogTitle: string;
  sharedCatalogBefore: string;
  sharedCatalogAfter: string;
  rowRulesTitle: string;
  rowRulesBody: string;
  rowRulesLink: string;
  runtimeConfigTitle: string;
  runtimeConfigBody: string;
  runtimeConfigLink: string;
  featuresTitle: string;
  featuresSubtitle: string;
  features: Array<{ icon: string; title: string; description: string }>;
  oneWorker: string;
  oneWorkerSubtitle: string;
  localDevelopment: string;
  localFeatures: string[];
  cloudflareEdge: string;
  cloudflareFeatures: string[];
  selfHost: string;
  workerdTemplate: string;
  workerdFeatures: string[];
  sdkHeadline: string;
  sdkSubtitle: string;
  readyTitle: string;
  readyBody: string;
  stats: {
    primaryDatabase: string;
    primaryDatabaseSub: string;
    tableApi: string;
    tableApiSub: string;
    dashboard: string;
    dashboardSub: string;
    sdks: string;
    oauth: string;
    oauthMore: string;
    productionModes: string;
  };
  entries: Record<string, { tag: string; title: string; description: string }>;
};

const english: HomeCopy = {
  pageTitle: 'Home',
  description: 'TypeScript backend for Cloudflare Workers',
  badge: 'Open Source · MIT License',
  heroTitleLine1: 'Open-source edge-native BaaS.',
  heroTitleLine2: 'One deployment. One primary database.',
  heroTaglineLine1: 'Open-source edge-native BaaS for Database, Auth, Storage, Functions, Room, and Admin UI.',
  heroTaglineLine2: 'Develop locally with Wrangler, then deploy to Cloudflare Workers.',
  devCommand: 'npm run dev -- --env-file .env.local',
  deployCommand: 'npm run flarebase -- deploy --env-file .env.worker',
  getStarted: 'Get Started →',
  whyFlarebase: 'Why FlareBase',
  deploymentGuide: 'Deployment Guide',
  chooseYourPath: 'Choose Your Path',
  chooseYourPathSubtitle:
    'Start with the angle you care about most: why the architecture matters, how to ship fast, how to extend the platform, or where to find the exact API surface.',
  openDocs: 'Open docs',
  onePrimaryDatabase: 'One Primary Database per Deployment',
  onePrimarySubtitle:
    'Business tables, auth, and control state share D1. Durable Objects support realtime features without creating per-tenant databases.',
  sharedCatalogTitle: 'A Shared Table Catalog',
  sharedCatalogBefore: 'Declare app tables once and query them with ',
  sharedCatalogAfter: '.',
  rowRulesTitle: 'Row Rules or Separate Deployments',
  rowRulesBody:
    'Use rules for logical workspace isolation. Use separate deployments for independent resources and failure domains.',
  rowRulesLink: 'Read about data isolation',
  runtimeConfigTitle: 'Explicit Runtime Configuration',
  runtimeConfigBody:
    'Choose a private env file or inject settings through your platform. The project template does not supply runtime secrets.',
  runtimeConfigLink: 'Configure a deployment',
  featuresTitle: 'Everything Built In',
  featuresSubtitle: 'Database · Auth · Storage · Functions · Room · Admin UI',
  features: [
    {
      icon: '🗄️',
      title: 'Database',
      description:
        'One D1 database with typed filters, atomic single-table batches, full-text search, and table-level migrations.',
    },
    {
      icon: '🔐',
      title: 'Authentication',
      description:
        'Email/password, magic link, phone/SMS, MFA, {count} OAuth providers ({providers} & more), and anonymous auth.',
    },
    {
      icon: '⚡',
      title: 'Database Subscriptions',
      description:
        'WebSocket live queries via onSnapshot with server-side filters. The SDK handles authentication and reconnects.',
    },
    {
      icon: '📦',
      title: 'Storage',
      description: 'R2-backed file storage with signed URLs, multipart uploads, and bucket-level access rules.',
    },
    {
      icon: '⚙️',
      title: 'App Functions',
      description:
        'DB triggers, HTTP endpoints, cron schedules, and auth hooks (beforeSignUp, afterSignIn, beforePasswordReset) — all server-side TypeScript.',
    },
    {
      icon: '🔒',
      title: 'Access Rules',
      description:
        'TypeScript access rules check the caller and the row. Enable the deny-by-default access policy with release: true.',
    },
  ],
  oneWorker: 'One Worker, Three Ways to Run',
  oneWorkerSubtitle:
    'Develop with Miniflare, deploy to managed Cloudflare Workers, or run the official workerd image yourself.',
  localDevelopment: 'Local Development',
  localFeatures: ['Wrangler with Miniflare', 'Hot reload and isolated local state'],
  cloudflareEdge: 'Cloudflare Edge',
  cloudflareFeatures: ['Cloudflare Workers runtime', 'Managed D1 and runtime bindings', 'Version-bound Worker secrets'],
  selfHost: 'Self-host with workerd',
  workerdTemplate: 'Official workerd Docker template',
  workerdFeatures: ['Single-instance deployment', 'Experimental bindings with persistent volumes'],
  sdkHeadline: 'JavaScript and TypeScript SDKs',
  sdkSubtitle: 'Client and admin SDKs generated from the same API contract.',
  readyTitle: 'Ready to Build?',
  readyBody: 'Start locally, then choose managed Cloudflare Workers or standalone workerd.',
  stats: {
    primaryDatabase: 'Primary database',
    primaryDatabaseSub: 'D1 per deployment',
    tableApi: 'Table API',
    tableApiSub: 'Filters, references, and atomic batches',
    dashboard: 'Dashboard',
    dashboardSub: 'Users, tables, analytics, and more',
    sdks: 'SDKs',
    oauth: 'OAuth Providers',
    oauthMore: '& more',
    productionModes: 'Production Modes',
  },
  entries: {},
};

const chinese: HomeCopy = {
  pageTitle: '首页',
  description: '面向 Cloudflare Workers 的 TypeScript 后端',
  badge: '开源 · MIT 许可证',
  heroTitleLine1: '开源的边缘原生后端。',
  heroTitleLine2: '一次部署。一个主数据库。',
  heroTaglineLine1: '在同一套 TypeScript 项目里提供数据库、认证、存储、函数、Room 和管理端。',
  heroTaglineLine2: '用 Wrangler 在本地开发，再部署到 Cloudflare Workers。',
  devCommand: english.devCommand,
  deployCommand: english.deployCommand,
  getStarted: '开始使用 →',
  whyFlarebase: '为什么选择 FlareBase',
  deploymentGuide: '部署指南',
  chooseYourPath: '选择路径',
  chooseYourPathSubtitle: '从你最关心的问题开始：架构为什么这样设计、如何尽快跑起来、如何扩展，或去哪里查 API。',
  openDocs: '打开文档',
  onePrimaryDatabase: '每个部署一个主数据库',
  onePrimarySubtitle: '业务表、认证和控制状态共用 D1。Durable Objects 承担实时能力，不为每个租户单独建库。',
  sharedCatalogTitle: '同一份表目录',
  sharedCatalogBefore: '表只声明一次，用 ',
  sharedCatalogAfter: ' 查询。',
  rowRulesTitle: '行级规则或独立部署',
  rowRulesBody: '用访问规则做工作区之间的逻辑隔离。需要独立资源和故障域时，分开部署。',
  rowRulesLink: '阅读数据隔离',
  runtimeConfigTitle: '显式运行时配置',
  runtimeConfigBody: '使用私有环境文件，或由平台注入配置。项目模板不提供运行时密钥。',
  runtimeConfigLink: '配置一次部署',
  featuresTitle: '内建能力',
  featuresSubtitle: '数据库 · 认证 · 存储 · 函数 · Room · 管理端',
  features: [
    {
      icon: '🗄️',
      title: '数据库',
      description: '一个 D1 数据库，支持类型化过滤、单表原子批写、全文搜索和表级迁移。',
    },
    {
      icon: '🔐',
      title: '认证',
      description:
        '邮箱密码、魔法链接、手机短信、MFA、{count} 个 OAuth 提供方（{providers} 等），以及匿名登录。',
    },
    {
      icon: '⚡',
      title: '数据库订阅',
      description: '通过 onSnapshot 做带服务端过滤的 WebSocket 实时查询。SDK 负责认证和重连。',
    },
    {
      icon: '📦',
      title: '存储',
      description: '基于 R2 的文件存储，支持签名 URL、分片上传和桶级访问规则。',
    },
    {
      icon: '⚙️',
      title: '应用函数',
      description: '数据库触发器、HTTP 端点、定时任务和认证钩子（beforeSignUp、afterSignIn、beforePasswordReset），都是服务端 TypeScript。',
    },
    {
      icon: '🔒',
      title: '访问规则',
      description: 'TypeScript 访问规则检查调用者和行。设置 release: true 后，未声明的客户端操作默认拒绝。',
    },
  ],
  oneWorker: '一个 Worker，三种运行方式',
  oneWorkerSubtitle: '用 Miniflare 开发，部署到托管的 Cloudflare Workers，或自行运行官方 workerd 镜像。',
  localDevelopment: '本地开发',
  localFeatures: ['Wrangler 与 Miniflare', '热重载和隔离的本地状态'],
  cloudflareEdge: 'Cloudflare 边缘',
  cloudflareFeatures: ['Cloudflare Workers 运行时', '托管的 D1 和运行时绑定', '与版本绑定的 Worker 密钥'],
  selfHost: 'workerd 自托管',
  workerdTemplate: '官方 workerd Docker 模板',
  workerdFeatures: ['单机部署', '带持久卷的实验性绑定'],
  sdkHeadline: 'JavaScript 与 TypeScript SDK',
  sdkSubtitle: '客户端和管理端 SDK 由同一份 API 契约生成。',
  readyTitle: '准备开始？',
  readyBody: '先在本地运行，再选择托管的 Cloudflare Workers 或独立的 workerd。',
  stats: {
    primaryDatabase: '主数据库',
    primaryDatabaseSub: '每个部署一个 D1',
    tableApi: '表 API',
    tableApiSub: '过滤、引用和原子批写',
    dashboard: '管理端',
    dashboardSub: '用户、表、分析等',
    sdks: 'SDK',
    oauth: 'OAuth 提供方',
    oauthMore: '等',
    productionModes: '生产运行方式',
  },
  entries: {
    '/docs/why-flarebase': {
      tag: '原因',
      title: '为什么选择 FlareBase',
      description: '了解成本、扩展、物理隔离，以及这套架构和以服务器为中心的 BaaS 有什么不同。',
    },
    '/docs/getting-started': {
      tag: '开始',
      title: '入门',
      description: '初始化项目，接上认证和数据库，先把后端跑起来，不必先做基础设施选型。',
    },
    '/docs/sdks': {
      tag: '构建',
      title: 'SDK',
      description: '为浏览器、服务端或 React Native 选择 SDK，并查看运行时验证矩阵。',
    },
    '/docs/plugins': {
      tag: '扩展',
      title: '插件',
      description: '安装、配置或编写插件，使用生命周期钩子、配置注入和运行时 API。',
    },
    '/docs/architecture': {
      tag: '运维',
      title: '架构',
      description: '查看请求路由、安全边界、部署内部结构，以及产品背后的控制面。',
    },
    '/docs/api': {
      tag: '参考',
      title: 'API 参考',
      description: '直接查看认证、数据库、存储、数据库订阅、函数、管理端和系统端点。',
    },
  },
};

export function getHomeCopy(locale: string): HomeCopy {
  return locale === 'zh-Hans' ? chinese : english;
}
