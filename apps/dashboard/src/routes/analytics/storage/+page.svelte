<script lang="ts">
  /**
   * Storage Analytics — file upload/download metrics dashboard.
   * Shows upload/download rates, bucket usage, transfer sizes.
   */
  import { onMount } from 'svelte';
  import { api } from '$lib/api';
  import { describeActionError } from '$lib/error-messages';
  import { getAnalyticsTimeFormatter, type PresetAnalyticsRange } from '$lib/analytics-range';
  import { toastError } from '$lib/stores/toast.svelte';
  import PageShell from '$lib/components/layout/PageShell.svelte';
  import { adminDashboardAnalyticsDocs } from '$lib/docs-links';
  import MetricCard from '$lib/components/charts/MetricCard.svelte';
  import TimeChart from '$lib/components/charts/TimeChart.svelte';
  import DistributionBar from '$lib/components/charts/DistributionBar.svelte';
  import TopList from '$lib/components/charts/TopList.svelte';
  import { t, tr } from '$lib/i18n';

  interface AnalyticsData {
    timeSeries: Array<{ timestamp: number; requests?: number; value?: number }>;
    summary: { totalRequests: number; totalErrors: number; avgLatency: number; uniqueUsers: number };
    breakdown: Array<{ label: string; count: number; percentage: number }>;
    topItems: Array<{ label: string; count: number; avgLatency: number; errorRate: number }>;
  }

  let loading = $state(true);
  let data = $state<AnalyticsData | null>(null);
  let range = $state<PresetAnalyticsRange>('24h');

  const ranges: Array<{ value: PresetAnalyticsRange; label: string }> = [
    { value: '1h', label: '1H' },
    { value: '6h', label: '6H' },
    { value: '24h', label: '24H' },
    { value: '7d', label: '7D' },
    { value: '30d', label: '30D' },
  ];

  let latestRequest = 0;

  async function fetchAnalytics() {
    const request = ++latestRequest;
    try {
      const res = await api.fetch<AnalyticsData>(`data/analytics?range=${range}&category=storage&metric=overview`);
      if (request === latestRequest) data = res;
    } catch (err) {
      if (request === latestRequest) toastError(describeActionError(err, t('analytics.storageLoadFailed')));
    } finally {
      if (request === latestRequest) loading = false;
    }
  }

  function handleRangeChange(newRange: PresetAnalyticsRange) {
    range = newRange;
    loading = true;
    void fetchAnalytics();
  }

  onMount(() => {
    void fetchAnalytics();
    const interval = setInterval(() => void fetchAnalytics(), 30_000);
    return () => {
      latestRequest++;
      clearInterval(interval);
    };
  });

  const errorRate = $derived(() => {
    if (!data?.summary) return 0;
    const { totalRequests, totalErrors } = data.summary;
    return totalRequests > 0 ? (totalErrors / totalRequests) * 100 : 0;
  });

  const chartData = $derived(() =>
    (data?.timeSeries || []).map(p => ({ timestamp: p.timestamp, value: p.requests ?? p.value ?? 0 }))
  );

  const chartTimeFormatter = $derived(getAnalyticsTimeFormatter(range));

  const breakdownItems = $derived(() =>
    (data?.breakdown || []).map(b => ({ label: b.label || $tr('analytics.other'), value: b.count }))
  );

  const topItems = $derived(() =>
    (data?.topItems || []).map(item => ({
      label: item.label,
      count: item.count,
      secondary: $tr('analytics.topSecondaryShort', { latency: Math.round(item.avgLatency), errorRate: item.errorRate.toFixed(1) }),
    }))
  );
</script>

<PageShell title={$tr('analytics.storageTitle')} description={$tr('analytics.storageDesc')} docsHref={adminDashboardAnalyticsDocs}>
  {#snippet actions()}
    <div class="range-selector">
      {#each ranges as r}
        <button
          class="range-btn"
          class:range-btn--active={range === r.value}
          onclick={() => handleRangeChange(r.value)}
        >{r.label}</button>
      {/each}
    </div>
  {/snippet}

  <div class="analytics-grid">
    <MetricCard label={$tr('analytics.storageOps')} value={data?.summary?.totalRequests ?? 0} {loading} />
    <MetricCard label={$tr('analytics.uniqueUsers')} value={data?.summary?.uniqueUsers ?? 0} {loading} />
    <MetricCard label={$tr('analytics.errorRate5xx')} value={errorRate().toFixed(1)} unit="%" {loading} />
    <MetricCard label={$tr('analytics.avgLatency')} value={Math.round(data?.summary?.avgLatency ?? 0)} unit="ms" {loading} />
  </div>

  <div class="analytics-chart">
    <TimeChart data={chartData()} type="line" height={240} label={$tr('analytics.storageOpsOverTime')} formatTime={chartTimeFormatter} {loading} color="#d97706" />
  </div>

  <div class="analytics-bottom">
    <DistributionBar items={breakdownItems()} title={$tr('analytics.storageDist')} {loading} />
    <TopList items={topItems()} title={$tr('analytics.topBuckets')} {loading} />
  </div>
</PageShell>
