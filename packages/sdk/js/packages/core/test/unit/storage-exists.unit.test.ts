import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlareBaseError } from '../../src/errors.js';
import { DefaultDbApi } from '../../src/generated/api-core.js';
import { HttpClient } from '../../src/http.js';
import { StorageBucket } from '../../src/storage.js';
import { HttpClientAdapter } from '../../src/transport-adapter.js';

const baseUrl = 'http://localhost';
const key = 'photos/cat #1.png';
const encodedKey = 'photos/cat%20%231.png';

afterEach(() => vi.unstubAllGlobals());

function bucketExists(client: HttpClient) {
  return new StorageBucket(client, 'files').exists(key);
}

function generatedExists(client: HttpClient) {
  return new DefaultDbApi(new HttpClientAdapter(client)).checkFileExists('files', encodedKey);
}

describe.each([
  { name: 'StorageBucket', exists: bucketExists },
  { name: 'generated storage API', exists: generatedExists },
])('$name existence check', ({ exists }) => {
  const client = new HttpClient({ baseUrl });

  it.each([[200, true], [404, false]] as const)('maps HEAD %i to %s', async (status, expected) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(exists(client)).resolves.toBe(expected);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `${baseUrl}/api/storage/files/${encodedKey}`,
      expect.objectContaining({ method: 'HEAD' }),
    );
  });

  it.each([401, 403, 429, 503])('rejects HEAD %i rather than reporting absence', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));
    const result = exists(client);
    await expect(result).rejects.toBeInstanceOf(FlareBaseError);
    await expect(result).rejects.toMatchObject({ status });
  });

  it('propagates connectivity failures', async () => {
    const error = new TypeError('network unavailable');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(error));
    await expect(exists(client)).rejects.toBe(error);
  });
});

it('keeps a raw HEAD 404 available as an HTTP error', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
  const client = new HttpClient({ baseUrl });
  await expect(client.headRaw('/missing')).rejects.toMatchObject({ status: 404 });
});
