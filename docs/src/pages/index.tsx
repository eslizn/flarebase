import React from 'react';
import Layout from '@theme/Layout';
import Link from '@docusaurus/Link';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import { getHomeCopy } from '../lib/homeCopy';
import { getPlatformToken } from '../lib/platformTokens';
import siteMetadata from '../../site-metadata.json';

const deployModeCount = siteMetadata.deployModes.length;
const oauthProviderCount = siteMetadata.oauthProviderCount;
const docsEntryPoints = siteMetadata.docsEntryPoints;

function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '');
}

export default function Home(): React.JSX.Element {
  const { siteConfig, i18n } = useDocusaurusContext();
  const copy = getHomeCopy(i18n.currentLocale);
  const oauthProviders = siteMetadata.oauthProviderExamples.join(', ');
  const homeStats = [
    { value: '1', label: copy.stats.primaryDatabase, sub: copy.stats.primaryDatabaseSub },
    { value: 'D1', label: copy.stats.tableApi, sub: copy.stats.tableApiSub },
    { value: '/admin', label: copy.stats.dashboard, sub: copy.stats.dashboardSub },
    { value: 'JS/TS', label: copy.stats.sdks, sub: siteMetadata.sdkPlatforms.join(' · ') },
    {
      value: String(oauthProviderCount),
      label: copy.stats.oauth,
      sub: `${siteMetadata.oauthFeaturedProviders.join(', ')} ${copy.stats.oauthMore}`,
    },
    {
      value: String(deployModeCount),
      label: copy.stats.productionModes,
      sub: siteMetadata.deployModes.join(' · '),
    },
  ];
  const features = copy.features.map((feature) => ({
    ...feature,
    description: fillTemplate(feature.description, {
      count: String(oauthProviderCount),
      providers: oauthProviders,
    }),
  }));

  return (
    <Layout title={copy.pageTitle} description={copy.description || siteConfig.tagline}>
      <main>
        <section className="hero-section">
          <p className="hero-badge">{copy.badge}</p>
          <h1 className="hero-title">
            {copy.heroTitleLine1}
            <br />
            {copy.heroTitleLine2}
          </h1>
          <p className="hero-tagline">
            {copy.heroTaglineLine1}
            <br />
            {copy.heroTaglineLine2}
          </p>
          <div className="hero-code">
            <code>{copy.devCommand}</code>
          </div>
          <div className="hero-buttons">
            <Link className="hero-btn hero-btn-primary" to="/docs/getting-started/quickstart">
              {copy.getStarted}
            </Link>
            <Link className="hero-btn hero-btn-secondary" to="/docs/why-flarebase">
              {copy.whyFlarebase}
            </Link>
          </div>
        </section>

        <section className="stats-section">
          <div className="stats-grid">
            {homeStats.map((stat) => (
              <div key={stat.label} className="stat-card">
                <div className="stat-value">{stat.value}</div>
                <div className="stat-label">{stat.label}</div>
                <div className="stat-sub">{stat.sub}</div>
              </div>
            ))}
          </div>
        </section>

        <section className="entrypoints-section">
          <h2>{copy.chooseYourPath}</h2>
          <p className="section-subtitle">{copy.chooseYourPathSubtitle}</p>
          <div className="entrypoints-grid">
            {docsEntryPoints.map((entry) => {
              const localized = copy.entries[entry.path];
              return (
                <Link key={entry.path} className="entry-card" to={entry.path}>
                  <div className="entry-card-tag">{localized?.tag ?? entry.tag}</div>
                  <h3>{localized?.title ?? entry.title}</h3>
                  <p>{localized?.description ?? entry.description}</p>
                  <div className="entry-card-footer">
                    <span>{copy.openDocs}</span>
                    <span aria-hidden="true">→</span>
                  </div>
                </Link>
              );
            })}
          </div>
        </section>

        <section className="features-section">
          <h2>{copy.onePrimaryDatabase}</h2>
          <p className="section-subtitle">{copy.onePrimarySubtitle}</p>
          <div className="features-grid">
            <div className="feature-card">
              <div className="feature-icon">🗄️</div>
              <h3>{copy.sharedCatalogTitle}</h3>
              <p>
                {copy.sharedCatalogBefore}
                <code>client.table(name)</code>
                {copy.sharedCatalogAfter}
              </p>
            </div>
            <div className="feature-card">
              <div className="feature-icon">🔒</div>
              <h3>{copy.rowRulesTitle}</h3>
              <p>{copy.rowRulesBody}</p>
              <Link to="/docs/why-flarebase/data-isolation">{copy.rowRulesLink}</Link>
            </div>
            <div className="feature-card">
              <div className="feature-icon">⚙️</div>
              <h3>{copy.runtimeConfigTitle}</h3>
              <p>{copy.runtimeConfigBody}</p>
              <Link to="/docs/getting-started/configuration#runtime-variables-and-secrets">
                {copy.runtimeConfigLink}
              </Link>
            </div>
          </div>
        </section>

        <section className="features-section">
          <h2>{copy.featuresTitle}</h2>
          <p className="section-subtitle">{copy.featuresSubtitle}</p>
          <div className="features-grid">
            {features.map((feature) => (
              <div key={feature.title} className="feature-card">
                <div className="feature-icon">{feature.icon}</div>
                <h3>{feature.title}</h3>
                <p>{feature.description}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="deploy-section">
          <h2>{copy.oneWorker}</h2>
          <p className="section-subtitle">{copy.oneWorkerSubtitle}</p>
          <div className="deploy-grid">
            <div className="deploy-card">
              <div className="deploy-card-header">
                <span className="deploy-icon">🛠️</span>
                <h3>{copy.localDevelopment}</h3>
              </div>
              <code className="deploy-cmd">{copy.devCommand}</code>
              <ul className="deploy-features">
                {copy.localFeatures.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
            <div className="deploy-card">
              <div className="deploy-card-header">
                <span className="deploy-icon">☁️</span>
                <h3>{copy.cloudflareEdge}</h3>
              </div>
              <code className="deploy-cmd">{copy.deployCommand}</code>
              <ul className="deploy-features">
                {copy.cloudflareFeatures.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
            <div className="deploy-card">
              <div className="deploy-card-header">
                <span className="deploy-icon">📦</span>
                <h3>{copy.selfHost}</h3>
              </div>
              <Link className="deploy-cmd" to="/docs/getting-started/workerd-self-host">
                {copy.workerdTemplate}
              </Link>
              <ul className="deploy-features">
                {copy.workerdFeatures.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        <section className="sdk-section">
          <h2>{i18n.currentLocale === 'zh-Hans' ? copy.sdkHeadline : siteMetadata.sdkHeadline}</h2>
          <p className="section-subtitle">{copy.sdkSubtitle}</p>
          <div className="sdk-icons">
            {[
              { key: 'JavaScript', label: 'JavaScript / TypeScript' },
              { key: 'React Native', label: 'React Native' },
            ].map((sdk) => {
              const token = getPlatformToken(sdk.key);
              return (
                <div key={sdk.key} className="sdk-icon">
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

        <section className="cta-section">
          <h2>{copy.readyTitle}</h2>
          <p>{copy.readyBody}</p>
          <div className="hero-buttons">
            <Link className="hero-btn hero-btn-primary" to="/docs/getting-started/quickstart">
              {copy.getStarted}
            </Link>
            <Link className="hero-btn hero-btn-secondary" to="/docs/getting-started/deployment">
              {copy.deploymentGuide}
            </Link>
          </div>
        </section>
      </main>
    </Layout>
  );
}
