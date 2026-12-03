import type { AssetsPort } from '@flarebase/ports';

export interface WorkersAssetsBinding {
  fetch(request: Request): Promise<Response>;
}

export function cloudflareAssets(binding?: WorkersAssetsBinding): AssetsPort | undefined {
  return binding === undefined ? undefined : { fetch: request => binding.fetch(request) };
}
