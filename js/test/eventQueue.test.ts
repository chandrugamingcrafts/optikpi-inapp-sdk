import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PopupClient, PopupHttpError } from '../src/client';
import { EventQueue, type StorageAdapter } from '../src/storage';
import type { PopupEvent, RequestContext } from '../src/types';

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

const ctxPlayer1: RequestContext = {
  apiKey: 'k1',
  playerToken: 'tok1',
  baseUrl: 'https://dev.optikpi.com/apigw',
  workspaceId: 'ws1',
  playerId: 'p1'
};

const ctxPlayer2: RequestContext = {
  ...ctxPlayer1,
  playerToken: 'tok2',
  playerId: 'p2'
};

describe('EventQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('deduplicates by (trackingId, type) and allows different types for same trackingId', () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });

    const imp: PopupEvent = { trackingId: 'trk_1', type: 'impression', at: '2026-10-28T09:20:01.000Z' };
    const click: PopupEvent = { trackingId: 'trk_1', type: 'click', at: '2026-10-28T09:20:05.000Z', buttonIndex: 0 };

    expect(queue.enqueue(imp, ctxPlayer1)).toBe(true);
    expect(queue.enqueue(imp, ctxPlayer1)).toBe(false);
    expect(queue.enqueue(click, ctxPlayer1)).toBe(true);
    expect(queue.size).toBe(2);
  });

  it('flushes about 2s after the last enqueued event (debounced)', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage, debounceMs: 2000 });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);

    queue.enqueue({ trackingId: 'trk_1', type: 'impression', at: '2026-10-28T09:20:01.000Z' }, ctxPlayer1);
    queue.scheduleFlush(client, ctxPlayer1);

    await vi.advanceTimersByTimeAsync(1500);
    expect(fetchMock).not.toHaveBeenCalled();

    // Another event resets the 2s debounce window
    queue.enqueue(
      { trackingId: 'trk_1', type: 'click', at: '2026-10-28T09:20:02.500Z', buttonIndex: 0 },
      ctxPlayer1
    );
    queue.scheduleFlush(client, ctxPlayer1);

    await vi.advanceTimersByTimeAsync(1500);
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://dev.optikpi.com/apigw/ingest/popup');
    const body = JSON.parse(init?.body as string) as { events: PopupEvent[] };
    expect(body.events).toHaveLength(2);
    expect(queue.size).toBe(0);
  });

  it('sends in batches of up to 50 events', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage, batchSize: 50 });
    const sentBatches: number[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string) as { events: PopupEvent[] };
      sentBatches.push(body.events.length);
      return new Response(null, { status: 204 });
    });
    const client = new PopupClient(fetchMock);

    for (let i = 0; i < 120; i += 1) {
      queue.enqueue(
        { trackingId: `trk_${i}`, type: 'impression', at: '2026-10-28T09:20:01.000Z' },
        ctxPlayer1
      );
    }

    await queue.flush(client, ctxPlayer1);
    expect(sentBatches).toEqual([50, 50, 20]);
    expect(queue.size).toBe(0);
  });

  it('keeps failed batches queued and retries on the next flush', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);

    queue.enqueue({ trackingId: 'trk_retry', type: 'impression', at: '2026-10-28T09:20:01.000Z' }, ctxPlayer1);

    await queue.flush(client, ctxPlayer1);
    expect(queue.size).toBe(1);

    await queue.flush(client, ctxPlayer1);
    expect(queue.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('only sends events belonging to the active player and leaves others queued', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);

    queue.enqueue({ trackingId: 'trk_p1', type: 'impression', at: '2026-10-28T09:20:01.000Z' }, ctxPlayer1);
    queue.enqueue({ trackingId: 'trk_p2', type: 'impression', at: '2026-10-28T09:20:02.000Z' }, ctxPlayer2);

    await queue.flush(client, ctxPlayer1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0]![1]?.body as string) as { events: PopupEvent[] };
    expect(body.events.map((e) => e.trackingId)).toEqual(['trk_p1']);
    expect(queue.size).toBe(1);

    await queue.flush(client, ctxPlayer2);
    expect(queue.size).toBe(0);
  });

  it('rethrows PopupHttpError on 401/403 and preserves queued events', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('', { status: 403 }));
    const client = new PopupClient(fetchMock);

    queue.enqueue({ trackingId: 'trk_auth', type: 'impression', at: '2026-10-28T09:20:01.000Z' }, ctxPlayer1);

    await expect(queue.flush(client, ctxPlayer1)).rejects.toBeInstanceOf(PopupHttpError);
    expect(queue.size).toBe(1);
  });

  it('propagates auth failure when an overlapping flush uses the same token', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => firstResponse)
      .mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);

    queue.enqueue({ trackingId: 'trk_overlap', type: 'impression', at: '2026-10-28T09:20:01.000Z' }, ctxPlayer1);

    const firstFlush = queue.flush(client, ctxPlayer1);
    // Overlapping lifecycle flush with the identical auth context.
    const overlapFlush = queue.flush(client, ctxPlayer1);

    resolveFirst(new Response('', { status: 403 }));
    await expect(firstFlush).rejects.toBeInstanceOf(PopupHttpError);
    await expect(overlapFlush).rejects.toBeInstanceOf(PopupHttpError);
    expect(queue.size).toBe(1);
    // Must not retry the refused token via the pending same-token flush.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries with a pending flush that replaces the player token', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const tokens: string[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url, init) => {
      const headers = init?.headers as Record<string, string>;
      tokens.push(headers['x-player-token']!);
      if (tokens.length === 1) return firstResponse;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = new PopupClient(fetchMock);

    queue.enqueue({ trackingId: 'trk_replace', type: 'impression', at: '2026-10-28T09:20:01.000Z' }, ctxPlayer1);

    const firstFlush = queue.flush(client, ctxPlayer1);
    const refreshed = { ...ctxPlayer1, playerToken: 'tok1-refreshed' };
    const overlapFlush = queue.flush(client, refreshed);

    resolveFirst(new Response('', { status: 403 }));
    await expect(firstFlush).resolves.toBeUndefined();
    await expect(overlapFlush).resolves.toBeUndefined();
    expect(queue.size).toBe(0);
    expect(tokens).toEqual(['tok1', 'tok1-refreshed']);
  });
});
