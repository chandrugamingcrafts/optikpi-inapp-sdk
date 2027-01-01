import { afterEach, describe, expect, it, vi } from 'vitest';
import { clampNextCheckAfterSec, PopupClient, PopupHttpError } from '../src/client';
import { OptikpiInAppController } from '../src/sdk';
import { EventQueue, ShownStore, type StorageAdapter } from '../src/storage';
import { SDK_HEADER_VALUE } from '../src/version';

function makeToken(sub: string, wid: string, exp = 9999999999): string {
  const b64 = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), 'utf-8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  return `${b64({ alg: 'ES256', typ: 'JWT' })}.${b64({ sub, wid, exp })}.sig`;
}

function createMemoryStorage(): StorageAdapter {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
    removeItem: (k) => {
      data.delete(k);
    }
  };
}

function readStagedBfcacheSnapshots(backing: StorageAdapter): string {
  const manifestRaw = backing.getItem(ShownStore.BFCACHE_EARNED_IMPRESSIONS_MANIFEST_KEY);
  let manifest: string[] = [];
  try {
    const parsed: unknown = manifestRaw ? JSON.parse(manifestRaw) : [];
    manifest = Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    manifest = [];
  }
  const chunks = [manifestRaw ?? ''];
  for (const stageId of manifest) {
    chunks.push(backing.getItem(`${ShownStore.BFCACHE_EARNED_IMPRESSION_KEY}.${stageId}`) ?? '');
  }
  return chunks.join('\n');
}

/** Waits for the SDK's double-rAF impression gate used after presentPopup. */
async function flushPaintFrames(): Promise<void> {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

function createSyncDoubleRaf(): {
  requestAnimationFrame: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame: (handle: number) => void;
  flushFrames: (frames?: number) => void;
} {
  let nextId = 0;
  const pending = new Map<number, FrameRequestCallback>();
  return {
    requestAnimationFrame: (callback) => {
      const id = ++nextId;
      pending.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id) => {
      pending.delete(id);
    },
    flushFrames: (frames = 2) => {
      for (let round = 0; round < frames; round += 1) {
        const callbacks = [...pending.values()];
        pending.clear();
        for (const cb of callbacks) cb(0);
      }
    }
  };
}

describe('PopupClient & fetch lifecycle', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('sends required auth, player token, and sdk version headers on GET /v1/inapp/popups', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          popups: [
            {
              id: 'p1',
              trackingId: 't1',
              createdAt: '2026-10-28T09:15:00Z',
              content: { version: 1, layout: 'modal', size: 'md', title: 'Hi' }
            }
          ],
          nextCheckAfterSec: 120
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const client = new PopupClient(fetchMock);
    const token = makeToken('player_1', 'ws_1');
    const result = await client.fetchPopups({
      apiKey: 'secret_key',
      playerToken: token,
      baseUrl: 'https://dev.optikpi.com/apigw/',
      workspaceId: 'ws_1',
      playerId: 'player_1'
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://dev.optikpi.com/apigw/v1/inapp/popups');
    expect(init?.method).toBe('GET');
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer secret_key',
      'x-player-token': token,
      'x-sdk-version': SDK_HEADER_VALUE
    });
    expect(result.popups).toHaveLength(1);
    expect(result.nextCheckAfterSec).toBe(120);
  });

  it('clamps nextCheckAfterSec between 30s and 24h with 300s default', () => {
    expect(clampNextCheckAfterSec(null)).toBe(300);
    expect(clampNextCheckAfterSec(undefined)).toBe(300);
    expect(clampNextCheckAfterSec(5)).toBe(30);
    expect(clampNextCheckAfterSec(120)).toBe(120);
    expect(clampNextCheckAfterSec(200_000)).toBe(86_400);
  });

  it('throws PopupHttpError with isAuthFailure on 401 and 403', async () => {
    const fetch401 = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('', { status: 401 }));
    const client = new PopupClient(fetch401);
    const ctx = {
      apiKey: 'k',
      playerToken: makeToken('p', 'w'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      workspaceId: 'w',
      playerId: 'p'
    };

    await expect(client.fetchPopups(ctx)).rejects.toSatisfy(
      (err: unknown) => err instanceof PopupHttpError && err.status === 401 && err.isAuthFailure
    );
  });

  it('does not fetch when playerToken is unreadable', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sdk = new OptikpiInAppController({ storage: createMemoryStorage() });

    await sdk.init({
      apiKey: 'key',
      playerToken: 'not-a-jwt',
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    sdk.logout();
  });

  it('starts fetching when setPlayerToken supplies the first readable token after unreadable init', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ popups: [], nextCheckAfterSec: 60 }), { status: 200 })
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sdk = new OptikpiInAppController({ storage: createMemoryStorage() });

    await sdk.init({
      apiKey: 'key',
      playerToken: 'not-a-jwt',
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await sdk.setPlayerToken(makeToken('p1', 'w1'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/inapp/popups');
    sdk.logout();
  });

  it('pauses on 403 and resumes when setPlayerToken provides a fresh token', async () => {
    let nowMs = 1_000_000;
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('', { status: 403 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ popups: [], nextCheckAfterSec: 60 }), { status: 200 })
      );

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sdk = new OptikpiInAppController({
      storage: createMemoryStorage(),
      now: () => nowMs
    });

    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Visibility change while paused should NOT fetch
    nowMs += 600_000;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Providing a new token resumes fetching
    await sdk.setPlayerToken(makeToken('p1', 'w1'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    sdk.logout();
  });

  it('skips expired and already-shown popups and shows newest first', async () => {
    const nowMs = Date.parse('2026-10-30T00:00:00Z');
    const storage = createMemoryStorage();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          popups: [
            {
              id: 'expired',
              trackingId: 't-exp',
              createdAt: '2026-10-29T12:00:00Z',
              expiresAt: '2026-10-29T23:59:59Z',
              content: { version: 1, layout: 'modal', size: 'md', title: 'Expired' }
            },
            {
              id: 'older',
              trackingId: 't-old',
              createdAt: '2026-10-28T00:00:00Z',
              expiresAt: '2026-11-01T00:00:00Z',
              content: { version: 1, layout: 'modal', size: 'md', title: 'Older' }
            },
            {
              id: 'newest',
              trackingId: 't-new',
              createdAt: '2026-10-29T10:00:00Z',
              expiresAt: '2026-11-01T00:00:00Z',
              content: { version: 1, layout: 'modal', size: 'md', title: 'Newest' }
            }
          ],
          nextCheckAfterSec: 60
        }),
        { status: 200 }
      )
    );

    const sdk = new OptikpiInAppController({ storage, now: () => nowMs });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const host = document.querySelector('[data-optikpi-inapp-host]');
    expect(host).not.toBeNull();
    const title = host!.shadowRoot!.querySelector('[data-testid="optikpi-title"]');
    expect(title?.textContent).toBe('Newest');

    // Shown id persisted under optikpi_inapp.shown
    expect(storage.getItem('optikpi_inapp.shown')).toContain('newest');
    sdk.logout();
  });

  it('flushes open-popup click events with the refreshed player token', async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const oldToken = makeToken('p1', 'w1', 9999999999);
    const newToken = makeToken('p1', 'w1', 9999999998);
    const eventTokens: string[] = [];

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_refresh',
                trackingId: 'trk_refresh',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Stay open',
                  buttons: [
                    {
                      label: 'Go',
                      style: 'primary',
                      action: { type: 'dismiss' }
                    }
                  ]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      const headers = init?.headers as Record<string, string>;
      eventTokens.push(headers['x-player-token']!);
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({ storage });
    await sdk.init({
      apiKey: 'key',
      playerToken: oldToken,
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    // Let the impression debounce flush with the original token, then refresh.
    await vi.advanceTimersByTimeAsync(2100);
    expect(eventTokens).toEqual([oldToken]);

    await sdk.setPlayerToken(newToken);

    const host = document.querySelector('[data-optikpi-inapp-host]')!;
    host.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!.click();
    await vi.advanceTimersByTimeAsync(2100);

    expect(eventTokens[eventTokens.length - 1]).toBe(newToken);
    sdk.logout();
    vi.useRealTimers();
  });

  it('ignores debounced ingest auth failures after the player token is replaced', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = createMemoryStorage();
    const oldToken = makeToken('p1', 'w1', 9999999999);
    const newToken = makeToken('p1', 'w1', 9999999998);
    const eventTokens: string[] = [];
    let resolveIngest!: (value: Response) => void;
    const ingestPost = new Promise<Response>((resolve) => {
      resolveIngest = resolve;
    });
    let ingestCalls = 0;

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              popups: [
                {
                  id: 'pop_debounce_auth',
                  trackingId: 'trk_debounce_auth',
                  createdAt: '2026-10-29T10:00:00Z',
                  content: {
                    version: 1,
                    layout: 'modal',
                    size: 'md',
                    title: 'Debounce auth',
                    buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                  }
                }
              ],
              nextCheckAfterSec: 60
            }),
            { status: 200 }
          )
        );
      }
      if (urlStr.endsWith('/ingest/popup')) {
        ingestCalls += 1;
        const headers = init?.headers as Record<string, string>;
        eventTokens.push(headers['x-player-token']!);
        if (ingestCalls === 1) return ingestPost;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    const sdk = new OptikpiInAppController({ storage });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await sdk.init({
      apiKey: 'key',
      playerToken: oldToken,
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    await vi.advanceTimersByTimeAsync(2100);
    expect(ingestCalls).toBe(1);
    expect(eventTokens).toEqual([oldToken]);

    const refresh = sdk.setPlayerToken(newToken);
    resolveIngest(new Response('', { status: 403 }));
    await refresh;
    await vi.advanceTimersByTimeAsync(0);

    expect(
      warnSpy.mock.calls.some((args) => String(args[0]).includes('pausing until new playerToken'))
    ).toBe(false);

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();
    await vi.advanceTimersByTimeAsync(2100);

    expect(eventTokens[eventTokens.length - 1]).toBe(newToken);
    sdk.logout();
    vi.useRealTimers();
  });

  it('ignores auth failures from obsolete in-flight popup fetches', async () => {
    let resolveFirst!: (value: Response) => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const firstFetch = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        if (fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/v1/inapp/popups')).length === 1) {
          firstStarted();
          return firstFetch;
        }
        return Promise.resolve(
          new Response(JSON.stringify({ popups: [], nextCheckAfterSec: 60 }), { status: 200 })
        );
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sdk = new OptikpiInAppController({ storage: createMemoryStorage() });

    const initPromise = sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    await firstStartedPromise;
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/v1/inapp/popups'))).toHaveLength(1);

    await sdk.setPlayerToken(makeToken('p1', 'w1'));
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/v1/inapp/popups'))).toHaveLength(2);

    resolveFirst(new Response('', { status: 403 }));
    await initPromise;

    // Late 403 from the obsolete fetch must not pause the refreshed session.
    await sdk.setPlayerToken(makeToken('p1', 'w1'));
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/v1/inapp/popups'))).toHaveLength(3);
    sdk.logout();
  });

  it('ignores stale popup fetch responses when a newer fetch completes first', async () => {
    const storage = createMemoryStorage();
    let resolveInit!: (value: Response) => void;
    let resolveOverlap!: (value: Response) => void;
    const initResponse = new Promise<Response>((resolve) => {
      resolveInit = resolve;
    });
    const overlapResponse = new Promise<Response>((resolve) => {
      resolveOverlap = resolve;
    });
    let popupGets = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url) => {
      const urlStr = String(url);
      if (!urlStr.endsWith('/v1/inapp/popups')) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      popupGets += 1;
      if (popupGets === 1) return initResponse;
      if (popupGets === 2) return overlapResponse;
      return Promise.resolve(
        new Response(JSON.stringify({ popups: [], nextCheckAfterSec: 60 }), { status: 200 })
      );
    });

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });

    const sdk = new OptikpiInAppController({ storage });
    const initPromise = sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    await Promise.resolve();
    expect(popupGets).toBe(1);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(popupGets).toBe(2);

    resolveOverlap(
      new Response(
        JSON.stringify({
          popups: [
            {
              id: 'pop_new',
              trackingId: 'trk_new',
              createdAt: '2026-11-01T10:00:00Z',
              content: { version: 1, layout: 'modal', size: 'md', title: 'New' }
            }
          ],
          nextCheckAfterSec: 60
        }),
        { status: 200 }
      )
    );
    await Promise.resolve();

    resolveInit(
      new Response(
        JSON.stringify({
          popups: [
            {
              id: 'pop_old',
              trackingId: 'trk_old',
              createdAt: '2026-10-01T10:00:00Z',
              content: { version: 1, layout: 'modal', size: 'md', title: 'Old' }
            }
          ],
          nextCheckAfterSec: 60
        }),
        { status: 200 }
      )
    );
    await initPromise;
    await Promise.resolve();

    const shown = storage.getItem('optikpi_inapp.shown') ?? '';
    expect(shown).toContain('pop_new');
    expect(shown).not.toContain('pop_old');
    sdk.logout();
  });

  it('pauses on auth failure from an overlapping fetch without a token change', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = createMemoryStorage();
    let resolveInit!: (value: Response) => void;
    let resolveOverlap!: (value: Response) => void;
    const initResponse = new Promise<Response>((resolve) => {
      resolveInit = resolve;
    });
    const overlapResponse = new Promise<Response>((resolve) => {
      resolveOverlap = resolve;
    });
    let popupGets = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url) => {
      const urlStr = String(url);
      if (!urlStr.endsWith('/v1/inapp/popups')) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      popupGets += 1;
      if (popupGets === 1) return initResponse;
      if (popupGets === 2) return overlapResponse;
      return Promise.resolve(
        new Response(JSON.stringify({ popups: [], nextCheckAfterSec: 60 }), { status: 200 })
      );
    });

    const sdk = new OptikpiInAppController({ storage });
    const initPromise = sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    await Promise.resolve();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(popupGets).toBe(2);

    resolveInit(new Response('', { status: 403 }));
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('fetch refused with 403; pausing until new playerToken')
      );
    });

    resolveOverlap(
      new Response(JSON.stringify({ popups: [], nextCheckAfterSec: 60 }), { status: 200 })
    );
    await initPromise;
    sdk.logout();
    vi.useRealTimers();
  });

  it('does not block popup delivery on a stalled event ingest during init', async () => {
    const storage = createMemoryStorage();
    storage.setItem(
      'optikpi_inapp.events',
      JSON.stringify([
        {
          id: 'q1',
          workspaceId: 'w1',
          playerId: 'p1',
          event: { type: 'dismiss', trackingId: 'trk_old', at: '2026-10-28T09:00:00.000Z' }
        }
      ])
    );

    let resolveIngest!: (value: Response) => void;

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/ingest/popup')) {
        return new Promise<Response>((resolve) => {
          resolveIngest = resolve;
        });
      }
      if (urlStr.endsWith('/v1/inapp/popups')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              popups: [
                {
                  id: 'pop_fast',
                  trackingId: 'trk_fast',
                  createdAt: '2026-10-29T10:00:00Z',
                  content: {
                    version: 1,
                    layout: 'modal',
                    size: 'md',
                    title: 'Delivered before ingest',
                    buttons: [{ label: 'Ok', style: 'primary', action: { type: 'dismiss' } }]
                  }
                }
              ],
              nextCheckAfterSec: 60
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    const sdk = new OptikpiInAppController({ storage });
    const initPromise = sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    await vi.waitFor(() => {
      expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();
    });
    await initPromise;

    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/v1/inapp/popups'))).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/ingest/popup'))).toBe(true);

    resolveIngest(new Response(null, { status: 204 }));
    await Promise.resolve();
    sdk.logout();
  });

  it('flushes queued events on visible even when popup fetch is throttled', async () => {
    let nowMs = 1_000_000;
    const storage = createMemoryStorage();
    let eventPostCount = 0;
    let resolveFailedPost!: () => void;
    const failedPostSeen = new Promise<void>((resolve) => {
      resolveFailedPost = resolve;
    });
    let resolveRetryPost!: () => void;
    const retryPostSeen = new Promise<void>((resolve) => {
      resolveRetryPost = resolve;
    });

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_vis',
                trackingId: 'trk_vis',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Hi',
                  buttons: [
                    {
                      label: 'Ok',
                      style: 'primary',
                      action: { type: 'dismiss' }
                    }
                  ]
                }
              }
            ],
            nextCheckAfterSec: 86_400
          }),
          { status: 200 }
        );
      }
      eventPostCount += 1;
      if (eventPostCount === 1) {
        resolveFailedPost();
        return new Response('', { status: 500 });
      }
      resolveRetryPost();
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      now: () => nowMs
    });

    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const host = document.querySelector('[data-optikpi-inapp-host]')!;
    host.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!.click();

    // Immediate flush via pagehide while "offline" leaves events queued.
    window.dispatchEvent(new Event('pagehide'));
    await failedPostSeen;
    expect(eventPostCount).toBe(1);

    // Become visible again before nextCheckAfterSec — fetch is throttled, flush must still run.
    nowMs += 60_000;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await retryPostSeen;

    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/inapp/popups'))).toHaveLength(
      1
    );
    expect(eventPostCount).toBeGreaterThan(1);
    sdk.logout();
  });

  it('does not advance fetch cooldown when a due GET fails', async () => {
    let nowMs = 1_000_000;
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ popups: [], nextCheckAfterSec: 86_400 }), { status: 200 })
      )
      .mockRejectedValueOnce(new TypeError('network error'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ popups: [], nextCheckAfterSec: 60 }), { status: 200 })
      );

    const sdk = new OptikpiInAppController({
      storage: createMemoryStorage(),
      now: () => nowMs
    });

    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Interval elapsed → due fetch fails with a network error.
    nowMs += 86_400_000;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Still due after the failure — next visibility should retry, not wait another 24h.
    nowMs += 1_000;
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    sdk.logout();
  });

  it('cancels a scheduled event flush when a fetch auth failure pauses the session', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    let nowMs = 1_000_000;
    let phase: 'ok' | 'hang' = 'ok';
    let resolveHang!: (value: Response) => void;
    const hang = new Promise<Response>((resolve) => {
      resolveHang = resolve;
    });
    const posts: unknown[] = [];

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        if (phase === 'ok') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                popups: [
                  {
                    id: 'pop_pause',
                    trackingId: 'trk_pause',
                    createdAt: '2026-10-29T10:00:00Z',
                    content: {
                      version: 1,
                      layout: 'modal',
                      size: 'md',
                      title: 'Pause',
                      close: { show: true, position: 'topRight', tapOutsideToClose: true },
                      buttons: []
                    }
                  }
                ],
                nextCheckAfterSec: 30
              }),
              { status: 200 }
            )
          );
        }
        return hang;
      }
      posts.push(init?.body);
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    const sdk = new OptikpiInAppController({
      storage: createMemoryStorage(),
      now: () => nowMs
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-close"]')!
      .click();

    // Dismiss scheduled a ~2s flush. A due GET then returns 403 before the timer fires.
    phase = 'hang';
    nowMs += 60_000;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();

    resolveHang(new Response('', { status: 403 }));
    await Promise.resolve();
    await Promise.resolve();

    const postsAfterPause = posts.length;
    await vi.advanceTimersByTimeAsync(2500);
    // Debounced flush must not POST with the refused token after auth pause.
    expect(posts.length).toBe(postsAfterPause);

    sdk.logout();
    vi.useRealTimers();
  });

  it('auto-dismisses toast content after autoDismissSec and records dismiss', async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const posts: string[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_toast',
                trackingId: 'trk_toast',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'toast',
                  size: 'sm',
                  title: 'Quick toast',
                  autoDismissSec: 1,
                  close: { show: false, tapOutsideToClose: false }
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      if (urlStr.endsWith('/ingest/popup')) {
        posts.push(init?.body as string);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 204 });
    });

    const paintFrames = createSyncDoubleRaf();
    const sdk = new OptikpiInAppController({
      storage,
      now: () => 1_000_000,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    try {
      await sdk.init({
        apiKey: 'key',
        playerToken: makeToken('p1', 'w1'),
        baseUrl: 'https://dev.optikpi.com/apigw',
        fetch: fetchMock
      });

      expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();
      paintFrames.flushFrames();
      await vi.advanceTimersByTimeAsync(1000);
      expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();
      await vi.advanceTimersByTimeAsync(2100);
      expect(posts.some((body) => body.includes('"type":"dismiss"'))).toBe(true);
    } finally {
      sdk.logout();
      vi.useRealTimers();
    }
  });

  it('presents a pending popup when setPlayerToken resumes after ingest auth pause', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = createMemoryStorage();
    storage.setItem(
      'optikpi_inapp.events',
      JSON.stringify([
        {
          id: 'q1',
          workspaceId: 'w1',
          playerId: 'p1',
          event: { type: 'dismiss', trackingId: 'trk_old', at: '2026-10-28T09:00:00.000Z' }
        }
      ])
    );
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });

    let resolvePopup!: (value: Response) => void;
    const popupResponse = new Promise<Response>((resolve) => {
      resolvePopup = resolve;
    });
    let popupFetches = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        popupFetches += 1;
        if (popupFetches === 1) return popupResponse;
        return new Promise(() => {});
      }
      if (urlStr.endsWith('/ingest/popup')) {
        return Promise.resolve(new Response('', { status: 403 }));
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    const sdk = new OptikpiInAppController({ storage });
    const initPromise = sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    resolvePopup(
      new Response(
        JSON.stringify({
          popups: [
            {
              id: 'pop_pending',
              trackingId: 'trk_pending',
              createdAt: '2026-10-29T10:00:00Z',
              content: { version: 1, layout: 'modal', size: 'md', title: 'Waiting' }
            }
          ],
          nextCheckAfterSec: 60
        }),
        { status: 200 }
      )
    );
    await initPromise;
    expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();

    const refresh = sdk.setPlayerToken(makeToken('p1', 'w1'));
    await Promise.resolve();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();
    });
    expect(popupFetches).toBe(2);
    void refresh;

    sdk.logout();
  });

  it('confirms impression and keeps the shown claim when the player acts before the second paint frame', async () => {
    const storage = createMemoryStorage();
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_early',
                trackingId: 'trk_early',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Early tap',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    paintFrames.flushFrames(1);
    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();

    expect(storage.getItem('optikpi_inapp.shown') ?? '').toContain('pop_early');
    expect(storage.getItem('optikpi_inapp.tracked') ?? '').toContain('trk_early:impression');
    paintFrames.flushFrames(1);
    expect((storage.getItem('optikpi_inapp.tracked') ?? '').match(/trk_early:impression/g)?.length).toBe(1);
    sdk.logout();
  });

  it('releases shown on pagehide before paint even when ingest auth is paused', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = createMemoryStorage();
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_auth_pause',
                trackingId: 'trk_auth_pause',
                createdAt: '2026-10-29T10:00:00Z',
                content: { version: 1, layout: 'modal', size: 'md', title: 'Paused' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      if (String(url).endsWith('/ingest/popup')) {
        return new Response('', { status: 403 });
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(storage.getItem('optikpi_inapp.shown') ?? '').toContain('pop_auth_pause');

    window.dispatchEvent(new Event('pagehide'));
    paintFrames.flushFrames();
    expect(storage.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_auth_pause');
    sdk.logout();
    vi.useRealTimers();
  });

  it('persists a mutex-deferred click on pagehide when ingest auth is paused', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    let ingestCalls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_auth_pause_click',
                trackingId: 'trk_auth_pause_click',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Paused',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      if (String(url).endsWith('/ingest/popup')) {
        ingestCalls += 1;
        return new Response('', { status: 403 });
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    paintFrames.flushFrames();
    await vi.advanceTimersByTimeAsync(2000);
    const ingestBeforeClick = ingestCalls;
    expect(ingestBeforeClick).toBeGreaterThanOrEqual(1);

    lockBusy = true;
    lockHeldAt = Date.now();
    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();
    lockBusy = false;

    window.dispatchEvent(new Event('pagehide'));
    paintFrames.flushFrames();

    const tracked = backing.getItem(EventQueue.TRACKED_KEY) ?? '';
    expect(tracked).toContain('trk_auth_pause_click:click');
    expect(ingestCalls).toBe(ingestBeforeClick);
    sdk.logout();
    vi.useRealTimers();
  });

  it('flushes a deferred click after setPlayerToken when ingest auth was paused', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    let ingestCalls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_resume_flush',
                trackingId: 'trk_resume_flush',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Resume',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      ingestCalls += 1;
      return ingestCalls === 1
        ? new Response('', { status: 403 })
        : new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    paintFrames.flushFrames();
    await vi.advanceTimersByTimeAsync(2100);
    const ingestAfterImpression = ingestCalls;
    expect(ingestAfterImpression).toBeGreaterThanOrEqual(1);

    lockBusy = true;
    lockHeldAt = Date.now();
    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();

    await sdk.setPlayerToken(makeToken('p1', 'w1'));
    lockBusy = false;
    await vi.advanceTimersByTimeAsync(2100);

    expect(ingestCalls).toBeGreaterThan(ingestAfterImpression);
    sdk.logout();
    vi.useRealTimers();
  });

  it('pauses when an orphan-only hidden flush is refused and does not resend on foreground', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const backing = createMemoryStorage();
    let failQueue = false;
    const storage: StorageAdapter = {
      getItem: (k) => backing.getItem(k),
      setItem: (k, v) => {
        if (failQueue && k === EventQueue.QUEUE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        backing.setItem(k, v);
      },
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    let ingestCalls = 0;
    let resolveOrphan!: (value: Response) => void;
    const orphanPost = new Promise<Response>((resolve) => {
      resolveOrphan = resolve;
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_orphan_auth',
                trackingId: 'trk_orphan_auth',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Orphan',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      ingestCalls += 1;
      if (ingestCalls === 1) return new Response(null, { status: 204 });
      return orphanPost;
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    try {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      await sdk.init({
        apiKey: 'key',
        playerToken: makeToken('p1', 'w1'),
        baseUrl: 'https://dev.optikpi.com/apigw',
        fetch: fetchMock
      });
      paintFrames.flushFrames();
      await vi.advanceTimersByTimeAsync(2100);
      expect(ingestCalls).toBe(1);

      failQueue = true;
      document
        .querySelector('[data-optikpi-inapp-host]')!
        .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
        .click();
      window.dispatchEvent(new Event('pagehide'));
      expect(ingestCalls).toBe(2);

      failQueue = false;
      resolveOrphan(new Response('', { status: 403 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('403'))).toBe(true);

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(2500);
      expect(ingestCalls).toBe(2);
      expect(backing.getItem(EventQueue.QUEUE_KEY) ?? '').toContain('trk_orphan_auth');
    } finally {
      sdk.logout();
      vi.useRealTimers();
    }
  });

  it('persists a mutex-deferred click on pagehide after re-init with unreadable token', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    let ingestCalls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_reinit_click',
                trackingId: 'trk_reinit_click',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Re-init',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      ingestCalls += 1;
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    paintFrames.flushFrames();
    await vi.advanceTimersByTimeAsync(2100);
    const ingestBeforeClick = ingestCalls;

    lockBusy = true;
    lockHeldAt = Date.now();
    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_reinit_click:click');

    await sdk.init({
      apiKey: 'key',
      playerToken: 'not-a-jwt',
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    lockBusy = false;
    window.dispatchEvent(new Event('pagehide'));

    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').toContain('trk_reinit_click:click');
    expect(backing.getItem(EventQueue.QUEUE_KEY) ?? '').toContain('trk_reinit_click');
    expect(ingestCalls).toBe(ingestBeforeClick);
    sdk.logout();
    vi.useRealTimers();
  });

  it('persists a mutex-deferred click on pagehide after logout without sending', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    let ingestCalls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_logout_click',
                trackingId: 'trk_logout_click',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Logout',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      ingestCalls += 1;
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    paintFrames.flushFrames();
    await vi.advanceTimersByTimeAsync(2100);
    const ingestBeforeClick = ingestCalls;
    expect(ingestBeforeClick).toBeGreaterThanOrEqual(1);

    lockBusy = true;
    lockHeldAt = Date.now();
    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_logout_click:click');

    sdk.logout();
    lockBusy = false;
    window.dispatchEvent(new Event('pagehide'));

    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').toContain('trk_logout_click:click');
    expect(backing.getItem(EventQueue.QUEUE_KEY) ?? '').toContain('trk_logout_click');
    expect(ingestCalls).toBe(ingestBeforeClick);
    vi.useRealTimers();
  });

  it('releases shown on pagehide before paint via durable intent when the mutex is busy', async () => {
    const backing = createMemoryStorage();
    let lockBusy = false;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_unload_mutex',
                trackingId: 'trk_unload_mutex',
                createdAt: '2026-10-29T10:00:00Z',
                content: { version: 1, layout: 'modal', size: 'md', title: 'Unload mutex' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    lockBusy = true;
    window.dispatchEvent(new Event('pagehide'));
    paintFrames.flushFrames();
    expect(backing.getItem('optikpi_inapp.shown') ?? '').toContain('pop_unload_mutex');
    expect(backing.getItem('optikpi_inapp.shown.release_intents') ?? '').toContain('pop_unload_mutex');
    sdk.logout();

    lockBusy = false;
    const sdk2 = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk2.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(
      document
        .querySelector('[data-optikpi-inapp-host]')
        ?.shadowRoot?.querySelector('[data-testid="optikpi-title"]')?.textContent
    ).toBe('Unload mutex');
    sdk2.logout();
  });

  it('releases provisional shown on BFCache pagehide and reclaims on pageshow', async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache',
                trackingId: 'trk_bfcache',
                createdAt: '2026-10-29T10:00:00Z',
                content: { version: 1, layout: 'modal', size: 'md', title: 'BFCache' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(storage.getItem('optikpi_inapp.shown') ?? '').toContain('pop_bfcache');

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);
    expect(storage.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_bfcache');

    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);
    paintFrames.flushFrames();
    await vi.advanceTimersByTimeAsync(2000);
    expect(storage.getItem('optikpi_inapp.shown') ?? '').toContain('pop_bfcache');

    sdk.logout();
    vi.useRealTimers();
  });

  it('retries BFCache shown reclaim when the mutex is busy at pageshow', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    let popupGets = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        popupGets += 1;
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_mutex',
                trackingId: 'trk_bfcache_mutex',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'BFCache mutex',
                  buttons: [{ label: 'Close', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);
    expect(backing.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_bfcache_mutex');

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);
    expect(backing.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_bfcache_mutex');

    lockBusy = false;
    await vi.advanceTimersByTimeAsync(50);
    expect(backing.getItem('optikpi_inapp.shown') ?? '').toContain('pop_bfcache_mutex');

    const host = document.querySelector('[data-optikpi-inapp-host]')!;
    host.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!.click();
    expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();
    expect(popupGets).toBe(1);

    sdk.logout();
    vi.useRealTimers();
  });

  it('dismisses a BFCache-restored modal when another document already claimed the popup', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    const storage: StorageAdapter = {
      getItem: (k) => backing.getItem(k),
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_lost',
                trackingId: 'trk_bfcache_lost',
                createdAt: '2026-10-29T10:00:00Z',
                content: { version: 1, layout: 'modal', size: 'md', title: 'Lost claim' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    backing.setItem('optikpi_inapp.shown', JSON.stringify(['pop_bfcache_lost']));

    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();
    sdk.logout();
    vi.useRealTimers();
  });

  it('dismisses an expired BFCache-restored popup instead of reclaiming shown', async () => {
    let nowMs = 1_000_000;
    const storage = createMemoryStorage();
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_expired',
                trackingId: 'trk_bfcache_expired',
                createdAt: '2026-10-29T10:00:00Z',
                expiresAt: new Date(nowMs + 60_000).toISOString(),
                content: { version: 1, layout: 'modal', size: 'md', title: 'Expired' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      now: () => nowMs,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    nowMs += 120_000;
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();
    expect(storage.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_bfcache_expired');
    sdk.logout();
  });

  it('defers impression until reclaim wins when the user acts while BFCache claim is contended', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const ingestBodies: string[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_click',
                trackingId: 'trk_bfcache_click',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Click pending reclaim',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      if (String(url).endsWith('/ingest/popup') && init?.body) {
        ingestBodies.push(String(init.body));
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_bfcache_click:impression');

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    const ingestBodiesBeforeClick = ingestBodies.length;

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();
    expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();
    expect(ingestBodies.length).toBe(ingestBodiesBeforeClick);
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_bfcache_click:impression');
    expect(backing.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_bfcache_click');

    lockBusy = false;
    await vi.advanceTimersByTimeAsync(50);
    paintFrames.flushFrames();
    await vi.advanceTimersByTimeAsync(2100);

    const hasImpression = ingestBodies.some((body) => {
      const parsed = JSON.parse(body) as { events: { type: string; trackingId: string }[] };
      return parsed.events.some(
        (event) => event.type === 'impression' && event.trackingId === 'trk_bfcache_click'
      );
    });
    const tracked = backing.getItem(EventQueue.TRACKED_KEY) ?? '';
    expect(hasImpression).toBe(true);
    expect(tracked).toContain('trk_bfcache_click:impression');
    expect(backing.getItem('optikpi_inapp.shown') ?? '').toContain('pop_bfcache_click');
    sdk.logout();
    vi.useRealTimers();
  });

  it('preserves the earned impression timestamp from the interaction through BFCache finalize', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-10-29T10:00:00.000Z'));
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const ingestBodies: string[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_ts',
                trackingId: 'trk_bfcache_ts',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Timestamp',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();

    lockBusy = false;
    window.dispatchEvent(new Event('pagehide'));
    const stagedBefore = readStagedBfcacheSnapshots(backing);
    expect(stagedBefore).toContain('earnedImpressionAt');
    expect(stagedBefore).toContain('2026-10-29T10:00:00.000Z');

    vi.setSystemTime(Date.parse('2026-10-29T10:01:00.000Z'));
    expect(readStagedBfcacheSnapshots(backing)).toContain('2026-10-29T10:00:00.000Z');
    sdk.logout();
    vi.useRealTimers();
  });

  it('finalizes BFCache impression after logout when claim was contended at click', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_logout_click',
                trackingId: 'trk_bfcache_logout_click',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Logout after click',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'custom', value: 'x' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_bfcache_logout_click:impression');

    sdk.logout();
    lockBusy = false;
    await vi.advanceTimersByTimeAsync(50);

    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').toContain('trk_bfcache_logout_click:impression');
    expect(backing.getItem('optikpi_inapp.shown') ?? '').toContain('pop_bfcache_logout_click');
    vi.useRealTimers();
  });

  it('records earned BFCache impression when reclaim runs after offer expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-10-29T10:00:00Z'));
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_exp_imp',
                trackingId: 'trk_bfcache_exp_imp',
                createdAt: '2026-10-29T10:00:00Z',
                expiresAt: '2026-10-29T12:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Expiry finalize',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();

    lockBusy = false;
    vi.setSystemTime(Date.parse('2026-10-29T14:00:00Z'));
    sdk.logout();
    await vi.advanceTimersByTimeAsync(50);

    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').toContain('trk_bfcache_exp_imp:impression');
    expect(backing.getItem('optikpi_inapp.shown') ?? '').toContain('pop_bfcache_exp_imp');
    vi.useRealTimers();
  });

  it('does not close a newer popup when a contended BFCache reclaim is lost', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    let popupGets = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        popupGets += 1;
        if (popupGets === 1) {
          return new Response(
            JSON.stringify({
              popups: [
                {
                  id: 'pop_bfcache_lost_a',
                  trackingId: 'trk_bfcache_lost_a',
                  createdAt: '2026-10-29T10:00:00Z',
                  content: {
                    version: 1,
                    layout: 'banner',
                    size: 'md',
                    title: 'Popup A',
                    autoDismissSec: 1,
                    buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                  }
                }
              ],
              nextCheckAfterSec: 60
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_lost_b',
                trackingId: 'trk_bfcache_lost_b',
                createdAt: '2026-10-29T11:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Popup B'
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();

    lockBusy = false;
    backing.setItem('optikpi_inapp.shown', JSON.stringify(['pop_bfcache_lost_a']));
    await sdk.setPlayerToken(makeToken('p1', 'w1'));
    expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(1200);
    expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_bfcache_lost_b:dismiss');
    sdk.logout();
    vi.useRealTimers();
  });

  it('finalizes BFCache impression after another popup is presented', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    let popupGets = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        popupGets += 1;
        if (popupGets === 1) {
          return new Response(
            JSON.stringify({
              popups: [
                {
                  id: 'pop_bfcache_a',
                  trackingId: 'trk_bfcache_a',
                  createdAt: '2026-10-29T10:00:00Z',
                  content: {
                    version: 1,
                    layout: 'modal',
                    size: 'md',
                    title: 'Popup A',
                    buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                  }
                }
              ],
              nextCheckAfterSec: 60
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_b',
                trackingId: 'trk_bfcache_b',
                createdAt: '2026-10-29T11:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Popup B'
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();
    expect(backing.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_bfcache_a');

    lockBusy = false;
    await sdk.setPlayerToken(makeToken('p1', 'w1'));
    expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(50);
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').toContain('trk_bfcache_a:impression');
    expect(backing.getItem('optikpi_inapp.shown') ?? '').toContain('pop_bfcache_a');
    sdk.logout();
    vi.useRealTimers();
  });

  it('cancels a newer popup paint impression when showTest replaces it while BFCache finalize is pending', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    let popupGets = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        popupGets += 1;
        if (popupGets === 1) {
          return new Response(
            JSON.stringify({
              popups: [
                {
                  id: 'pop_bfcache_showtest_a',
                  trackingId: 'trk_bfcache_showtest_a',
                  createdAt: '2026-10-29T10:00:00Z',
                  content: {
                    version: 1,
                    layout: 'modal',
                    size: 'md',
                    title: 'Popup A',
                    buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                  }
                }
              ],
              nextCheckAfterSec: 60
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_showtest_b',
                trackingId: 'trk_bfcache_showtest_b',
                createdAt: '2026-10-29T11:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Popup B'
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();

    lockBusy = false;
    await sdk.setPlayerToken(makeToken('p1', 'w1'));
    expect(backing.getItem('optikpi_inapp.shown') ?? '').toContain('pop_bfcache_showtest_b');

    sdk.showTest({
      version: 1,
      layout: 'modal',
      size: 'sm',
      title: 'Preview'
    });
    paintFrames.flushFrames();
    await vi.advanceTimersByTimeAsync(50);

    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_bfcache_showtest_b:impression');
    expect(backing.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_bfcache_showtest_b');
    sdk.logout();
    vi.useRealTimers();
  });

  it('persists earned BFCache finalization across non-persisted navigation', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_nav',
                trackingId: 'trk_bfcache_nav',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Navigate away',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehidePersisted = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehidePersisted, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehidePersisted);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();

    lockBusy = false;
    window.dispatchEvent(new Event('pagehide'));
    expect(readStagedBfcacheSnapshots(backing)).toContain('pop_bfcache_nav');

    const resumed = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await resumed.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    await vi.advanceTimersByTimeAsync(50);
    paintFrames.flushFrames();
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').toContain('trk_bfcache_nav:impression');
    expect(backing.getItem('optikpi_inapp.shown') ?? '').toContain('pop_bfcache_nav');
    resumed.logout();
    vi.useRealTimers();
  });

  it('stages earned BFCache finalization under the original player after token switch', async () => {
    vi.useFakeTimers();
    const tokenP1 = makeToken('player_a', 'w1');
    const tokenP2 = makeToken('player_b', 'w1');
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_owner',
                trackingId: 'trk_bfcache_owner',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Owner',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: tokenP1,
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehidePersisted = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehidePersisted, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehidePersisted);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();

    lockBusy = false;
    await sdk.setPlayerToken(tokenP2);
    window.dispatchEvent(new Event('pagehide'));

    const stagedRaw = readStagedBfcacheSnapshots(backing);
    expect(stagedRaw).toContain('player_a');
    expect(stagedRaw).not.toContain('player_b');
    expect(stagedRaw).toContain(tokenP1);

    const sdkB = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdkB.init({
      apiKey: 'key',
      playerToken: tokenP2,
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(readStagedBfcacheSnapshots(backing)).toContain('player_a');

    const sdkA = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdkA.init({
      apiKey: 'key',
      playerToken: tokenP1,
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    await vi.advanceTimersByTimeAsync(50);
    paintFrames.flushFrames();
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').toContain('trk_bfcache_owner:impression');
    sdkA.logout();
    sdkB.logout();
    vi.useRealTimers();
  });

  it('stages earned BFCache finalization on persisted pagehide', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_persist_hide',
                trackingId: 'trk_bfcache_persist_hide',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Persist hide',
                  buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehidePersisted = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehidePersisted, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehidePersisted);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();

    lockBusy = false;
    const pagehideOut = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehideOut, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehideOut);

    expect(readStagedBfcacheSnapshots(backing)).toContain('pop_bfcache_persist_hide');
    sdk.logout();
    vi.useRealTimers();
  });

  it('does not confirm BFCache reclaim on programmatic logout', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_logout',
                trackingId: 'trk_bfcache_logout',
                createdAt: '2026-10-29T10:00:00Z',
                content: { version: 1, layout: 'modal', size: 'md', title: 'Logout pending' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    sdk.logout();
    expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_bfcache_logout:impression');
    vi.useRealTimers();
  });

  it('does not record impression when paint frames resume after expiry', async () => {
    let nowMs = 1_000_000;
    const storage = createMemoryStorage();
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_frame_expired',
                trackingId: 'trk_frame_expired',
                createdAt: '2026-10-29T10:00:00Z',
                expiresAt: new Date(nowMs + 60_000).toISOString(),
                content: { version: 1, layout: 'modal', size: 'md', title: 'Frame expiry' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      now: () => nowMs,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    nowMs += 120_000;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    paintFrames.flushFrames();

    expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();
    expect(storage.getItem(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_frame_expired:impression');
    expect(storage.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_frame_expired');
    sdk.logout();
  });

  it('resumes BFCache shown reclaim after the tab becomes visible again', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = false;
    let lockHeldAt = 0;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_bfcache_vis',
                trackingId: 'trk_bfcache_vis',
                createdAt: '2026-10-29T10:00:00Z',
                content: { version: 1, layout: 'modal', size: 'md', title: 'BFCache visibility' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const pagehide = new Event('pagehide') as PageTransitionEvent;
    Object.defineProperty(pagehide, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pagehide);

    lockBusy = true;
    lockHeldAt = Date.now();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true, configurable: true });
    window.dispatchEvent(pageshow);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(backing.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_bfcache_vis');

    lockBusy = false;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(50);

    expect(backing.getItem('optikpi_inapp.shown') ?? '').toContain('pop_bfcache_vis');
    expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();

    sdk.logout();
    vi.useRealTimers();
  });

  it('releases shown when pagehide happens before the second paint frame', async () => {
    const storage = createMemoryStorage();
    const paintFrames = createSyncDoubleRaf();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_unload',
                trackingId: 'trk_unload',
                createdAt: '2026-10-29T10:00:00Z',
                content: { version: 1, layout: 'modal', size: 'md', title: 'Unload' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();

    window.dispatchEvent(new Event('pagehide'));
    paintFrames.flushFrames();
    expect(storage.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_unload');
    sdk.logout();
  });

  it('does not persist shown or impression when logout happens before the first painted frame', async () => {
    const storage = createMemoryStorage();
    const paintFrames = createSyncDoubleRaf();
    let ingestPosts = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_flash',
                trackingId: 'trk_flash',
                createdAt: '2026-10-29T10:00:00Z',
                content: { version: 1, layout: 'modal', size: 'md', title: 'Flash' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      if (String(url).endsWith('/ingest/popup')) {
        ingestPosts += 1;
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({
      storage,
      requestAnimationFrame: paintFrames.requestAnimationFrame,
      cancelAnimationFrame: paintFrames.cancelAnimationFrame
    });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();
    sdk.logout();
    paintFrames.flushFrames();

    expect(storage.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_flash');
    expect(storage.getItem('optikpi_inapp.tracked') ?? '').not.toContain('trk_flash:impression');
    expect(ingestPosts).toBe(0);
  });

  it('lets a refreshed session flush events while an obsolete ingest POST is still pending', async () => {
    const storage = createMemoryStorage();
    storage.setItem(
      'optikpi_inapp.events',
      JSON.stringify([
        {
          id: 'q_old',
          workspaceId: 'w1',
          playerId: 'p1',
          event: { type: 'dismiss', trackingId: 'trk_old', at: '2026-10-28T09:00:00.000Z' }
        }
      ])
    );

    let rejectStalled!: (reason?: unknown) => void;
    const stalledIngest = new Promise<Response>((_resolve, reject) => {
      rejectStalled = reject;
    });
    let ingestCalls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/ingest/popup')) {
        ingestCalls += 1;
        if (ingestCalls === 1) {
          init?.signal?.addEventListener(
            'abort',
            () => {
              rejectStalled(new DOMException('The operation was aborted', 'AbortError'));
            },
            { once: true }
          );
          return stalledIngest;
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (urlStr.endsWith('/v1/inapp/popups')) {
        return Promise.resolve(
          new Response(JSON.stringify({ popups: [], nextCheckAfterSec: 60 }), { status: 200 })
        );
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    const sdk = new OptikpiInAppController({ storage });
    const tokenV1 = makeToken('p1', 'w1');
    const initPromise = sdk.init({
      apiKey: 'key',
      playerToken: tokenV1,
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    await vi.waitFor(() => expect(ingestCalls).toBe(1));

    const tokenV2 = makeToken('p1', 'w1', 9999999990);
    const refreshPromise = sdk.setPlayerToken(tokenV2);
    await vi.waitFor(() => expect(ingestCalls).toBeGreaterThanOrEqual(2));
    await refreshPromise;
    await initPromise;

    await vi.waitFor(() => expect(storage.getItem('optikpi_inapp.events')).toBe('[]'));
    sdk.logout();
  });

  it('does not mark shown or send impression while the document is hidden', async () => {
    const storage = createMemoryStorage();
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_hidden',
                trackingId: 'trk_hidden',
                createdAt: '2026-10-29T10:00:00Z',
                content: { version: 1, layout: 'modal', size: 'md', title: 'Hidden' }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({ storage });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();
    expect(storage.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_hidden');

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();

    expect(document.querySelector('[data-optikpi-inapp-host]')).not.toBeNull();
    expect(storage.getItem('optikpi_inapp.shown')).toContain('pop_hidden');
    sdk.logout();
  });

  it('keeps the open modal when a refresh fetch returns another popup', async () => {
    const storage = createMemoryStorage();
    let popupFetch = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        popupFetch += 1;
        const id = popupFetch === 1 ? 'pop_first' : 'pop_second';
        return new Response(
          JSON.stringify({
            popups: [
              {
                id,
                trackingId: `trk_${id}`,
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: id,
                  buttons: [
                    { label: 'Ok', style: 'primary', action: { type: 'dismiss' } }
                  ]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({ storage });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const firstTitle = document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector('[data-testid="optikpi-title"]')!.textContent;
    expect(firstTitle).toBe('pop_first');

    // Same-player token refresh fetches again while the modal is still open.
    await sdk.setPlayerToken(makeToken('p1', 'w1', 9999999998));
    expect(popupFetch).toBe(2);

    const stillFirst = document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector('[data-testid="optikpi-title"]')!.textContent;
    expect(stillFirst).toBe('pop_first');
    expect(storage.getItem('optikpi_inapp.shown') ?? '').not.toContain('pop_second');

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
      .click();

    await flushPaintFrames();

    const secondTitle = document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector('[data-testid="optikpi-title"]')!.textContent;
    expect(secondTitle).toBe('pop_second');
    expect(storage.getItem('optikpi_inapp.shown')).toContain('pop_second');
    sdk.logout();
  });

  it('reports click buttonIndex from the delivered array after dropping an invalid button', async () => {
    const storage = createMemoryStorage();
    const sentPayloads: Array<{ events: Array<{ type: string; buttonIndex?: number }> }> = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      if (String(url).endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_idx',
                trackingId: 'trk_idx',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Index',
                  buttons: [
                    { label: 'X', style: 'primary', action: { type: 'teleport' } },
                    { label: 'Y', style: 'primary', action: { type: 'dismiss' } }
                  ]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      sentPayloads.push({
        events: (JSON.parse(init?.body as string) as { events: Array<{ type: string; buttonIndex?: number }> })
          .events
      });
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({ storage });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    document
      .querySelector('[data-optikpi-inapp-host]')!
      .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-1"]')!
      .click();

    window.dispatchEvent(new Event('pagehide'));
    await new Promise((r) => setTimeout(r, 0));

    const click = sentPayloads.flatMap((p) => p.events).find((e) => e.type === 'click');
    expect(click?.buttonIndex).toBe(1);
    sdk.logout();
  });

  it('tracks impression and click without dismiss on button click, and flushes with keepalive on pagehide', async () => {
    const storage = createMemoryStorage();
    const sentPayloads: Array<{ events: unknown[]; keepalive?: boolean }> = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        return new Response(
          JSON.stringify({
            popups: [
              {
                id: 'pop_btn',
                trackingId: 'trk_btn',
                createdAt: '2026-10-29T10:00:00Z',
                content: {
                  version: 1,
                  layout: 'modal',
                  size: 'md',
                  title: 'Click me',
                  buttons: [
                    {
                      label: 'Dismiss button',
                      style: 'primary',
                      action: { type: 'dismiss' }
                    }
                  ]
                }
              }
            ],
            nextCheckAfterSec: 60
          }),
          { status: 200 }
        );
      }
      sentPayloads.push({
        events: (JSON.parse(init?.body as string) as { events: unknown[] }).events,
        keepalive: init?.keepalive
      });
      return new Response(null, { status: 204 });
    });

    const sdk = new OptikpiInAppController({ storage });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });
    await flushPaintFrames();

    const host = document.querySelector('[data-optikpi-inapp-host]')!;
    host.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!.click();

    // Trigger pagehide to flush immediately with keepalive: true
    window.dispatchEvent(new Event('pagehide'));
    await new Promise((r) => setTimeout(r, 0));

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]!.keepalive).toBe(true);
    const types = (sentPayloads[0]!.events as Array<{ type: string; buttonIndex?: number }>).map(
      (e) => ({ type: e.type, buttonIndex: e.buttonIndex })
    );
    expect(types).toEqual([
      { type: 'impression', buttonIndex: undefined },
      { type: 'click', buttonIndex: 0 }
    ]);
    sdk.logout();
  });

  it('pauses when a keepalive remainder is refused after the overlapped post succeeds', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let nowMs = 1_000_000;
    const storage = createMemoryStorage();
    let popupGets = 0;
    let eventPosts = 0;
    let resolveImpression!: (value: Response) => void;
    const impressionPost = new Promise<Response>((resolve) => {
      resolveImpression = resolve;
    });
    let resolveRemainder!: (value: Response) => void;
    const remainderPost = new Promise<Response>((resolve) => {
      resolveRemainder = resolve;
    });

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        popupGets += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              popups: [
                {
                  id: 'pop_keep',
                  trackingId: 'trk_keep',
                  createdAt: '2026-10-29T10:00:00Z',
                  content: {
                    version: 1,
                    layout: 'modal',
                    size: 'md',
                    title: 'Keepalive',
                    buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                  }
                }
              ],
              nextCheckAfterSec: 60
            }),
            { status: 200 }
          )
        );
      }
      eventPosts += 1;
      if (eventPosts === 1) return impressionPost;
      if (eventPosts === 2) return remainderPost;
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    const sdk = new OptikpiInAppController({ storage, now: () => nowMs });
    try {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      await sdk.init({
        apiKey: 'key',
        playerToken: makeToken('p1', 'w1'),
        baseUrl: 'https://dev.optikpi.com/apigw',
        fetch: fetchMock
      });

      await vi.advanceTimersByTimeAsync(2100);
      expect(eventPosts).toBe(1);

      document
        .querySelector('[data-optikpi-inapp-host]')!
        .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
        .click();
      window.dispatchEvent(new Event('pagehide'));
      expect(eventPosts).toBe(2);
      const lastCall = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
      expect(lastCall?.[1]?.keepalive).toBe(true);

      resolveImpression(new Response(null, { status: 204 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(eventPosts).toBe(2);

      resolveRemainder(new Response('', { status: 403 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('403'))).toBe(true);

      nowMs += 120_000;
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(2500);
      expect(eventPosts).toBe(2);
      expect(popupGets).toBe(1);
    } finally {
      sdk.logout();
      vi.useRealTimers();
    }
  });

  it('ignores a keepalive remainder refusal after the player token is replaced', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = createMemoryStorage();
    const oldToken = makeToken('p1', 'w1', 9999999999);
    const newToken = makeToken('p1', 'w1', 9999999998);
    let popupGets = 0;
    const eventTokens: string[] = [];
    let resolveImpression!: (value: Response) => void;
    const impressionPost = new Promise<Response>((resolve) => {
      resolveImpression = resolve;
    });
    let resolveRemainder!: (value: Response) => void;
    const remainderPost = new Promise<Response>((resolve) => {
      resolveRemainder = resolve;
    });

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/v1/inapp/popups')) {
        popupGets += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              popups: [
                {
                  id: 'pop_replace',
                  trackingId: 'trk_replace',
                  createdAt: '2026-10-29T10:00:00Z',
                  content: {
                    version: 1,
                    layout: 'modal',
                    size: 'md',
                    title: 'Replace',
                    buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
                  }
                }
              ],
              nextCheckAfterSec: 60
            }),
            { status: 200 }
          )
        );
      }
      const headers = init?.headers as Record<string, string>;
      eventTokens.push(headers['x-player-token']!);
      if (eventTokens.length === 1) return impressionPost;
      if (eventTokens.length === 2) return remainderPost;
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    const sdk = new OptikpiInAppController({ storage });
    try {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      await sdk.init({
        apiKey: 'key',
        playerToken: oldToken,
        baseUrl: 'https://dev.optikpi.com/apigw',
        fetch: fetchMock
      });

      await vi.advanceTimersByTimeAsync(2100);
      document
        .querySelector('[data-optikpi-inapp-host]')!
        .shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!
        .click();
      window.dispatchEvent(new Event('pagehide'));
      expect(eventTokens).toHaveLength(2);

      const refresh = sdk.setPlayerToken(newToken);
      resolveRemainder(new Response('', { status: 403 }));
      await vi.advanceTimersByTimeAsync(0);
      resolveImpression(new Response(null, { status: 204 }));
      await refresh;
      await vi.waitFor(() => {
        expect(eventTokens).toHaveLength(3);
      });

      expect(warnSpy).not.toHaveBeenCalled();
      expect(eventTokens).toEqual([oldToken, oldToken, newToken]);
      expect(popupGets).toBe(2);
    } finally {
      sdk.logout();
      vi.useRealTimers();
    }
  });

  it('still shows a popup when persisting the shown claim fails', async () => {
    const data = new Map<string, string>();
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (k === 'optikpi_inapp.shown') {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          popups: [
            {
              id: 'pop_quota',
              trackingId: 'trk_quota',
              createdAt: '2026-10-29T10:00:00Z',
              content: { version: 1, layout: 'modal', size: 'md', title: 'Still here' }
            }
          ],
          nextCheckAfterSec: 60
        }),
        { status: 200 }
      )
    );

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    const sdk = new OptikpiInAppController({ storage });
    await sdk.init({
      apiKey: 'key',
      playerToken: makeToken('p1', 'w1'),
      baseUrl: 'https://dev.optikpi.com/apigw',
      fetch: fetchMock
    });

    const title = document
      .querySelector('[data-optikpi-inapp-host]')
      ?.shadowRoot?.querySelector('[data-testid="optikpi-title"]');
    expect(title?.textContent).toBe('Still here');
    expect(data.has('optikpi_inapp.shown')).toBe(false);
    sdk.logout();
  });

  it('shows a popup after the storage mutex is released', async () => {
    vi.useFakeTimers();
    const data = new Map<string, string>();
    let locked = true;
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (locked && k === 'optikpi_inapp.lock') return `${Date.now()}-other-tab`;
        return data.get(k) ?? null;
      },
      setItem: (k, v) => {
        if (locked && k === 'optikpi_inapp.lock') return;
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          popups: [
            {
              id: 'pop_busy',
              trackingId: 'trk_busy',
              createdAt: '2026-10-29T10:00:00Z',
              expiresAt: '2026-10-29T10:01:00Z',
              content: { version: 1, layout: 'modal', size: 'md', title: 'Still waiting' }
            }
          ],
          nextCheckAfterSec: 300
        }),
        { status: 200 }
      )
    );

    const sdk = new OptikpiInAppController({
      storage,
      now: () => Date.parse('2026-10-29T10:00:30Z')
    });
    try {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      await sdk.init({
        apiKey: 'key',
        playerToken: makeToken('p1', 'w1'),
        baseUrl: 'https://dev.optikpi.com/apigw',
        fetch: fetchMock
      });

      expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();
      expect(data.get('optikpi_inapp.shown') ?? '').not.toContain('pop_busy');

      locked = false;
      await vi.advanceTimersByTimeAsync(50);

      const title = document
        .querySelector('[data-optikpi-inapp-host]')
        ?.shadowRoot?.querySelector('[data-testid="optikpi-title"]');
      expect(title?.textContent).toBe('Still waiting');
      expect(data.get('optikpi_inapp.shown')).toContain('pop_busy');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      sdk.logout();
      vi.useRealTimers();
    }
  });
});
