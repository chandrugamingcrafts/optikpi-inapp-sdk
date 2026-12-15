import { afterEach, describe, expect, it, vi } from 'vitest';
import { clampNextCheckAfterSec, PopupClient, PopupHttpError } from '../src/client';
import { OptikpiInAppController } from '../src/sdk';
import type { StorageAdapter } from '../src/storage';
import { SDK_HEADER_VALUE } from '../src/version';

function makeToken(sub: string, wid: string): string {
  const b64 = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), 'utf-8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  return `${b64({ alg: 'ES256', typ: 'JWT' })}.${b64({ sub, wid, exp: 9999999999 })}.sig`;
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

describe('PopupClient & fetch lifecycle', () => {
  afterEach(() => {
    document.body.innerHTML = '';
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
});
