import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpClient } from '../../src/http.js';
import { StorageBucket } from '../../src/storage.js';

describe('StorageBucket uploads', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['photo.png', new Blob(['contents']), undefined, 'image/png'],
    ['download', new Blob(['contents'], { type: 'image/jpeg' }), undefined, 'image/jpeg'],
    ['photo.jpg', new File(['contents'], 'photo.jpg', { type: 'image/jpeg' }), 'image/png', 'image/png'],
  ] as const)('sends the resolved content type for %s', async (key, data, contentType, expected) => {
    const fetchMock = vi.fn(async (_url: string, options: RequestInit) => {
      const file = (options.body as FormData).get('file') as File;
      expect(file.type).toBe(expected);
      expect(await file.text()).toBe('contents');
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const bucket = new StorageBucket(new HttpClient({ baseUrl: 'http://localhost' }), 'files');
    await bucket.upload(key, data, { contentType });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('does not start a new or resumed upload with an already-aborted signal', async () => {
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const bucket = new StorageBucket(new HttpClient({ baseUrl: 'http://localhost' }), 'files');
    const reason = new Error('cancelled before upload');
    const options = { signal: AbortSignal.abort(reason) };
    const data = new Blob(['contents']);
    await expect(bucket.upload('key', data, options)).rejects.toBe(reason);
    await expect(bucket.resumeUpload('key', 'upload-id', data, options)).rejects.toBe(reason);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
