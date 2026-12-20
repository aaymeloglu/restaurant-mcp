import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { AxiosError } from 'axios';

// Never touch the real credential store from a test
vi.mock('../../dist/credentials.js', () => ({
  getCredential: vi.fn((key) => Promise.resolve({ 'resy-email': 'a@example.com', 'resy-password': 'pw' }[key] ?? null)),
  getStoredCredential: vi.fn(() => Promise.resolve(null)),
  setCredential: vi.fn(() => Promise.resolve()),
}));

const { resyClient } = await import('../../dist/platforms/resy.js');
import { cache } from '../../dist/services/cache.js';

function httpError(status) {
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', undefined, undefined,
    { status, data: {}, statusText: '', headers: {}, config: {} });
}

describe('ResyPlatformClient.isAvailable', () => {
  beforeEach(() => cache.clear());
  afterEach(() => vi.restoreAllMocks());

  it('refreshes an expired token instead of reporting Resy as unavailable', async () => {
    vi.spyOn(resyClient, 'ensureCredentials').mockResolvedValue(undefined);
    const refresh = vi.spyOn(resyClient, 'refreshToken').mockResolvedValue(true);
    const get = vi.spyOn(resyClient.client, 'get')
      .mockRejectedValueOnce(httpError(419))
      .mockResolvedValueOnce({ status: 200, data: {} });
    expect(await resyClient.isAvailable()).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('reports Resy as unavailable when the token cannot be refreshed', async () => {
    vi.spyOn(resyClient, 'ensureCredentials').mockResolvedValue(undefined);
    vi.spyOn(resyClient, 'refreshToken').mockResolvedValue(false);
    vi.spyOn(resyClient.client, 'get').mockRejectedValue(httpError(419));
    expect(await resyClient.isAvailable()).toBe(false);
  });

  it('shares one login between requests that find the token expired at the same time', async () => {
    const post = vi.spyOn(resyClient.client, 'post').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return { data: { token: 'fresh' } };
    });
    const results = await Promise.all([resyClient.refreshToken(), resyClient.refreshToken()]);
    expect(results).toEqual([true, true]);
    expect(post.mock.calls.filter(([url]) => url === '/3/auth/password')).toHaveLength(1);
  });
});
