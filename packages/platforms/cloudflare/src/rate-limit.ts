import type { RateLimitPort } from '@flarebase/ports';

export interface WorkersRateLimitBinding {
  limit(input: { key: string }): Promise<{ success: boolean }>;
}

export function cloudflareRateLimit(binding?: WorkersRateLimitBinding): RateLimitPort | undefined {
  return binding === undefined ? undefined : {
    async consume(key) {
      return (await binding.limit({ key })).success === true;
    },
  };
}
