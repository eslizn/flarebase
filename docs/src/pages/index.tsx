import React from 'react';
import Layout from '@theme/Layout';
import Link from '@docusaurus/Link';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import { getPlatformToken } from '../lib/platformTokens';
import siteMetadata from '../../site-metadata.json';

const deployModeCount = siteMetadata.deployModes.length;
const oauthProviderCount = siteMetadata.oauthProviderCount;
const docsEntryPoints = siteMetadata.docsEntryPoints;
const homeSdkItems = [
  { key: 'JavaScript', label: 'JavaScript / TypeScript' },
  { key: 'React Native', label: 'React Native' },
];
const homeStats = [
  { value: '1', label: 'Primary database', sub: 'D1 per deployment' },
  { value: 'D1', label: 'Table API', sub: 'Filters, references, and atomic batches' },
  { value: '/admin', label: 'Dashboard', sub: 'Users, tables, analytics, and more' },
  {
    value: 'JS/TS',
    label: 'SDKs',
    sub: siteMetadata.sdkPlatforms.join(' · '),
  },
  {
    value: String(oauthProviderCount),
    label: 'OAuth Providers',
    sub: `${siteMetadata.oauthFeaturedProviders.join(', ')} & more`,
  },
  {
    value: String(deployModeCount),
    label: 'Production Modes',
    sub: siteMetadata.deployModes.join(' · '),
  },
];

function HeroSection() {
  return (
    <section className="hero-section">
      <p className="hero-badge">Open Source · MIT License</p>
      <h1 className="hero-title">
        Open-source edge-native BaaS.
        <br />
        One deployment. One primary database.
      </h1>
      <p className="hero-tagline">
        Open-source edge-native BaaS for Database, Auth, Storage, Functions, Room, and Admin UI.
        <br />
        Develop locally with Wrangler, then deploy to Cloudflare Workers.
      </p>
      <div className="hero-code">
        <code>npm run dev -- --env-file .env.local</code>
      </div>
      <div className="hero-buttons">
        <Link className="hero-btn hero-btn-primary" to="/docs/getting-started/quickstart">
          Get Started →
        </Link>
        <Link className="hero-btn hero-btn-secondary" to="/docs/why-flarebase">
          Why FlareBase
        </Link>
      </div>
    </section>
  );
}

function StatsSection() {
  return (
    <section className="stats-section">
      <div className="stats-grid">
        {homeStats.map((s, i) => (
          <div key={i} className="stat-card">
            <div className="stat-value">{s.value}</div>
            <div className="stat-label">{s.label}</div>
            <div className="stat-sub">{s.sub}</div>
          </div>
        ))}
      </div>
    </section>
  );
}

function EntryPointsSection() {
  return (
    <section className="entrypoints-section">
      <h2>Choose Your Path</h2>
      <p className="section-subtitle">
        Start with the angle you care about most: why the architecture matters, how to ship fast,
        how to extend the platform, or where to find the exact API surface.
      </p>
      <div className="entrypoints-grid">
        {docsEntryPoints.map((entry) => (
          <Link key={entry.path} className="entry-card" to={entry.path}>
            <div className="entry-card-tag">{entry.tag}</div>
            <h3>{entry.title}</h3>
            <p>{entry.description}</p>
            <div className="entry-card-footer">
              <span>Open docs</span>
              <span aria-hidden="true">→</span>
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}

function DeploymentBoundariesSection() {
  return (
    <section className="features-section">
      <h2>One Primary Database per Deployment</h2>
      <p className="section-subtitle">
        Business tables, auth, and control state share D1. Durable Objects support
        realtime features without creating per-tenant databases.
      </p>
      <div className="features-grid">
        <div className="feature-card">
          <div className="feature-icon">🗄️</div>
          <h3>A Shared Table Catalog</h3>
          <p>Declare app tables once and query them with <code>client.table(name)</code>.</p>
        </div>
        <div className="feature-card">
          <div className="feature-icon">🔒</div>
          <h3>Row Rules or Separate Deployments</h3>
          <p>
            Use rules for logical workspace isolation. Use separate deployments for
            independent resources and failure domains.
          </p>
          <Link to="/docs/why-flarebase/data-isolation">Read about data isolation</Link>
        </div>
        <div className="feature-card">
          <div className="feature-icon">⚙️</div>
          <h3>Explicit Runtime Configuration</h3>
          <p>
            Choose a private env file or inject settings through your platform. The
            project template does not supply runtime secrets.
          </p>
          <Link to="/docs/getting-started/configuration#runtime-variables-and-secrets">Configure a deployment</Link>
        </div>
      </div>
    </section>
  );
}

const features = [
  {
    icon: '🗄️',
    title: 'Database',
    description:
      'One D1 database with typed filters, atomic single-table batches, full-text search, and table-level migrations.',
  },
  {
    icon: '🔐',
    title: 'Authentication',
    description: `Email/password, magic link, phone/SMS, MFA, ${oauthProviderCount} OAuth providers (${siteMetadata.oauthProviderExamples.join(', ')} & more), and anonymous auth.`,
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
    description:
      'R2-backed file storage with signed URLs, multipart uploads, and bucket-level access rules.',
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
];

function FeaturesSection() {
  return (
    <section className="features-section">
      <h2>Everything Built In</h2>
      <p className="section-subtitle">
        Database · Auth · Storage · Functions · Room · Admin UI
      </p>
      <div className="features-grid">
        {features.map((f, i) => (
          <div key={i} className="feature-card">
            <div className="feature-icon">{f.icon}</div>
            <h3>{f.title}</h3>
            <p>{f.description}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function DeploySection() {
  return (
    <section className="deploy-section">
      <h2>One Worker, Three Ways to Run</h2>
      <p className="section-subtitle">
        Develop with Miniflare, deploy to managed Cloudflare Workers, or run the official workerd image yourself.
      </p>
      <div className="deploy-grid">
        <div className="deploy-card">
          <div className="deploy-card-header">
            <span className="deploy-icon">🛠️</span>
            <h3>Local Development</h3>
          </div>
          <code className="deploy-cmd">npm run dev -- --env-file .env.local</code>
          <ul className="deploy-features">
            <li>Wrangler with Miniflare</li>
            <li>Hot reload and isolated local state</li>
          </ul>
        </div>
        <div className="deploy-card">
          <div className="deploy-card-header">
            <span className="deploy-icon">☁️</span>
            <h3>Cloudflare Edge</h3>
          </div>
          <code className="deploy-cmd">npm run flarebase -- deploy --env-file .env.worker</code>
          <ul className="deploy-features">
            <li>Cloudflare Workers runtime</li>
            <li>Managed D1 and runtime bindings</li>
            <li>Version-bound Worker secrets</li>
          </ul>
        </div>
        <div className="deploy-card">
          <div className="deploy-card-header">
            <span className="deploy-icon">📦</span>
            <h3>Self-host with workerd</h3>
          </div>
          <Link className="deploy-cmd" to="/docs/getting-started/workerd-self-host">Official workerd Docker template</Link>
          <ul className="deploy-features">
            <li>Single-instance deployment</li>
            <li>Experimental bindings with persistent volumes</li>
          </ul>
        </div>
      </div>
    </section>
  );
}

function SDKSection() {
  return (
    <section className="sdk-section">
      <h2>
        {siteMetadata.sdkHeadline}
      </h2>
      <p className="section-subtitle">
        Client and admin SDKs generated from the same API contract.
      </p>
      <div className="sdk-icons">
        {homeSdkItems.map((sdk, i) => {
          const token = getPlatformToken(sdk.key);
          return (
            <div key={`${sdk.key}-${i}`} className="sdk-icon">
              {token.logoSrc ? (
                <img src={token.logoSrc} alt={sdk.label} className="sdk-logo" loading="lazy" />
              ) : (
                <span className="sdk-token" style={token.style} aria-hidden="true">
                  {token.short}
                </span>
              )}
              <span className="sdk-name">{sdk.label}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function CTASection() {
  return (
    <section className="cta-section">
      <h2>Ready to Build?</h2>
      <p>Start locally, then choose managed Cloudflare Workers or standalone workerd.</p>
      <div className="hero-buttons">
        <Link className="hero-btn hero-btn-primary" to="/docs/getting-started/quickstart">
          Get Started →
        </Link>
        <Link className="hero-btn hero-btn-secondary" to="/docs/getting-started/deployment">
          Deployment Guide
        </Link>
      </div>
    </section>
  );
}

export default function Home(): React.JSX.Element {
  const { siteConfig } = useDocusaurusContext();
  return (
    <Layout title="Home" description={siteConfig.tagline}>
      <main>
        <HeroSection />
        <StatsSection />
        <EntryPointsSection />
        <DeploymentBoundariesSection />
        <FeaturesSection />
        <DeploySection />
        <SDKSection />
        <CTASection />
      </main>
    </Layout>
  );
}
