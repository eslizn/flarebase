import { FlareBaseError, networkError, parseErrorResponse } from '@flarebase/core';

interface RefreshResponse {
  accessToken?: string;
  refreshToken?: string;
  message?: string;
}

export async function refreshAccessToken(baseUrl: string, refreshToken: string): Promise<{
  accessToken: string;
  refreshToken: string;
}> {
  const refreshUrl = `${baseUrl.replace(/\/$/, '')}/api/auth/refresh`;
  let response: Response;

  try {
    response = await fetch(refreshUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
  } catch (error) {
    throw networkError(
      `Auth session refresh could not reach ${refreshUrl}. Make sure the FlareBase server is running and reachable.`,
      { cause: error },
    );
  }

  const body = await response.json().catch(() => null) as RefreshResponse | null;
  if (!response.ok) {
    throw parseErrorResponse(response.status, body);
  }

  if (!body?.accessToken || !body?.refreshToken) {
    throw new FlareBaseError(500, 'Invalid auth refresh response.');
  }

  return {
    accessToken: body.accessToken,
    refreshToken: body.refreshToken,
  };
}
