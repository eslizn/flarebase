let startupPromise: Promise<void> | null = null;

async function detectWorkersTestRuntime(): Promise<boolean> {
  try {
    await import('cloudflare:test');
    return true;
  } catch {
    return false;
  }
}

export async function ensureServerStartup(): Promise<void> {
  if (startupPromise) {
    return startupPromise;
  }

  startupPromise = (async () => {
    const [
      { resolveStartupConfig },
      generatedConfigModule,
      { initFunctionRegistry },
      runtimeConfigModule,
      { isTrustedFlareBaseTestBuild },
    ] = await Promise.all([
      import('./startup-config.js'),
      import('../generated-config.js'),
      import('../_functions-registry.js'),
      import('./runtime-config.js'),
      import('./release-runtime-integrity.js'),
    ]);

    try {
      const processEnv = typeof process !== 'undefined' ? process.env : undefined;
      const isTestBuild = isTrustedFlareBaseTestBuild();
      const preferTestConfig = await detectWorkersTestRuntime() || isTestBuild;
      const existingConfig = runtimeConfigModule.parseConfig();
      const resolvedConfig = await resolveStartupConfig(
        generatedConfigModule.default,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        async () => import('../../flarebase.test.config.ts' as any),
        processEnv,
        { preferTestConfig },
      );

      if (resolvedConfig && Object.keys(existingConfig).length === 0) {
        runtimeConfigModule.setConfig(resolvedConfig);
      }
    } catch (err) {
      console.error('[FlareBase] Failed to initialize config at startup:', err);
      throw err;
    }

    initFunctionRegistry();
  })().catch((err) => {
    startupPromise = null;
    throw err;
  });

  return startupPromise;
}
