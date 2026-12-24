import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PopupClient, PopupHttpError } from '../src/client';
import { EventQueue, ShownStore, type ShownClaimResult, type StorageAdapter } from '../src/storage';
import type { PopupEvent, RequestContext } from '../src/types';

function createMemoryStorage(): StorageAdapter {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
    removeItem: (k) => {
      data.delete(k);
    },
    listKeys: (prefix) => [...data.keys()].filter((key) => key.startsWith(prefix))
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

  it('retries enqueue after losing lock ownership mid-mutation', () => {
    vi.useRealTimers();
    const backing = createMemoryStorage();
    let stealLockOnQueueWrite = true;
    const storage: StorageAdapter = {
      getItem: (k) => backing.getItem(k),
      setItem: (k, v) => {
        backing.setItem(k, v);
        if (k === EventQueue.QUEUE_KEY && stealLockOnQueueWrite) {
          stealLockOnQueueWrite = false;
          backing.removeItem('optikpi_inapp.lock');
        }
      },
      removeItem: (k) => backing.removeItem(k)
    };
    const queue = new EventQueue({ storage });
    const owner = { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId };
    expect(
      queue.enqueue(
        { trackingId: 'trk_lock_retry', type: 'click', at: '2026-10-28T09:20:02.000Z' },
        owner
      )
    ).toBe(true);
    expect(queue.size).toBe(1);
    vi.useFakeTimers();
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

  it('leaves a failed enqueue retryable when the queue write does not persist', async () => {
    const data = new Map<string, string>();
    let failQueue = true;
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (failQueue && k === EventQueue.QUEUE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const queue = new EventQueue({ storage });
    const click: PopupEvent = {
      trackingId: 'trk_click',
      type: 'click',
      at: '2026-10-28T09:20:05.000Z',
      buttonIndex: 0
    };

    expect(queue.enqueue(click, ctxPlayer1)).toBe(false);
    expect(queue.size).toBe(0);
    expect(data.get(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_click:click');

    failQueue = false;
    await vi.advanceTimersByTimeAsync(50);
    expect(queue.size).toBe(1);
    expect(data.get(EventQueue.TRACKED_KEY)).toContain('trk_click:click');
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

  it('does not exceed batch size when prepending keepalive orphans to a full batch', async () => {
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
    const queue = new EventQueue({ storage, batchSize: 50 });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);

    for (let i = 0; i < 50; i += 1) {
      queue.enqueue(
        { trackingId: `trk_${i}`, type: 'impression', at: '2026-10-28T09:20:01.000Z' },
        ctxPlayer1
      );
    }

    const click: PopupEvent = {
      trackingId: 'trk_orphan',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };
    lockBusy = true;
    expect(
      queue.enqueue(click, ctxPlayer1, {
        client,
        owner: { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId },
        resolveContext: () => ctxPlayer1,
        isEligible: () => true
      })
    ).toBe(false);
    lockBusy = false;
    queue.prepareForUnloadFlush();

    const sentBatches: number[] = [];
    fetchMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string) as { events: PopupEvent[] };
      sentBatches.push(body.events.length);
      return new Response(null, { status: 204 });
    });

    await queue.flush(client, ctxPlayer1);
    expect(sentBatches).toEqual([50, 1]);
    expect(sentBatches.every((n) => n <= 50)).toBe(true);
    expect(queue.size).toBe(0);
  });

  it('sends memory-only orphans before persisted events in keepalive remainder dispatch', async () => {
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
    const queue = new EventQueue({ storage, batchSize: 50 });
    for (let i = 0; i < 100; i += 1) {
      queue.enqueue(
        { trackingId: `trk_${i}`, type: 'impression', at: '2026-10-28T09:20:01.000Z' },
        ctxPlayer1
      );
    }

    let resolveFirst!: (value: Response) => void;
    const firstGate = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const payloads: Array<{ events: PopupEvent[]; keepalive?: boolean }> = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      payloads.push({
        events: (JSON.parse(init?.body as string) as { events: PopupEvent[] }).events,
        keepalive: init?.keepalive
      });
      if (payloads.length === 1) return firstGate;
      return new Response(null, { status: 204 });
    });
    const client = new PopupClient(fetchMock);

    const first = queue.flush(client, ctxPlayer1);
    await Promise.resolve();

    const click: PopupEvent = {
      trackingId: 'trk_orphan_first',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };
    lockBusy = true;
    lockHeldAt = Date.now();
    expect(
      queue.enqueue(click, ctxPlayer1, {
        client,
        owner: { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId },
        resolveContext: () => ctxPlayer1,
        isEligible: () => true
      })
    ).toBe(false);
    queue.prepareForUnloadFlush();
    lockBusy = false;

    void queue.flush(client, ctxPlayer1, { keepalive: true });
    await Promise.resolve();

    const orphanKeepalive = payloads.find(
      (p) => p.keepalive === true && p.events.some((e) => e.trackingId === 'trk_orphan_first')
    );
    expect(orphanKeepalive).toBeDefined();
    expect(orphanKeepalive!.events).toEqual([
      {
        trackingId: 'trk_orphan_first',
        type: 'click',
        at: '2026-10-28T09:20:02.000Z',
        buttonIndex: 0
      }
    ]);

    resolveFirst(new Response(null, { status: 204 }));
    await first;
  });

  it('uses keepalive on later batches after an overlapping keepalive flush starts', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage, batchSize: 50 });
    for (let i = 0; i < 125; i += 1) {
      queue.enqueue(
        { trackingId: `trk_${i}`, type: 'impression', at: '2026-10-28T09:20:01.000Z' },
        ctxPlayer1
      );
    }

    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      calls += 1;
      if (calls === 1) {
        await firstGate;
      }
      return new Response(null, { status: 204 });
    });
    const client = new PopupClient(fetchMock);

    const firstFlush = queue.flush(client, ctxPlayer1);
    await Promise.resolve();
    expect(calls).toBe(1);

    void queue.flush(client, ctxPlayer1, { keepalive: true });
    releaseFirst();
    await firstFlush;

    const keepaliveFlags = fetchMock.mock.calls.map((call) => call[1]?.keepalive);
    expect(keepaliveFlags[0]).toBeFalsy();
    expect(keepaliveFlags.length).toBeGreaterThan(1);
    expect(keepaliveFlags.slice(1).every((flag) => flag === true)).toBe(true);
    expect(queue.size).toBe(0);
  });

  it('drains memory-only orphans on an ordinary flush when the persistent queue is empty', async () => {
    const backing = createMemoryStorage();
    let lockBusy = true;
    let lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const queue = new EventQueue({ storage });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);
    const click: PopupEvent = {
      trackingId: 'trk_orphan_only',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };

    expect(
      queue.enqueue(click, ctxPlayer1, {
        client,
        owner: { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId },
        resolveContext: () => ctxPlayer1,
        isEligible: () => true
      })
    ).toBe(false);
    queue.prepareForUnloadFlush();
    lockBusy = false;
    expect(queue.size).toBe(0);

    await queue.flush(client, ctxPlayer1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as { events: PopupEvent[] };
    expect(body.events.some((e) => e.trackingId === 'trk_orphan_only')).toBe(true);
  });

  it('pauses on auth failure from a detached orphan-only keepalive flush', async () => {
    const backing = createMemoryStorage();
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const queue = new EventQueue({ storage });
    const click: PopupEvent = {
      trackingId: 'trk_orphan_auth',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };
    expect(
      queue.enqueue(click, ctxPlayer1, {
        client: new PopupClient(vi.fn()),
        owner: { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId },
        resolveContext: () => ctxPlayer1,
        isEligible: () => true
      })
    ).toBe(false);
    queue.prepareForUnloadFlush();
    expect(queue.size).toBe(0);

    let resolveSend!: (value: Response) => void;
    const send = new Promise<Response>((resolve) => {
      resolveSend = resolve;
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => send);
    const client = new PopupClient(fetchMock);
    let paused = false;
    const pending = queue.flush(
      client,
      ctxPlayer1,
      { keepalive: true },
      () => !paused,
      () => {
        paused = true;
      }
    );
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await pending;
    expect(paused).toBe(false);

    lockBusy = false;
    resolveSend(new Response('', { status: 403 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(paused).toBe(true);
    expect(queue.size).toBe(1);

    await queue.flush(client, ctxPlayer1, undefined, () => !paused);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ignores an orphan-only keepalive auth failure when the session is no longer eligible', async () => {
    const backing = createMemoryStorage();
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const queue = new EventQueue({ storage });
    expect(
      queue.enqueue(
        {
          trackingId: 'trk_orphan_stale',
          type: 'click',
          at: '2026-10-28T09:20:02.000Z',
          buttonIndex: 0
        },
        ctxPlayer1
      )
    ).toBe(false);
    queue.prepareForUnloadFlush();

    let resolveSend!: (value: Response) => void;
    const send = new Promise<Response>((resolve) => {
      resolveSend = resolve;
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => send);
    const client = new PopupClient(fetchMock);
    let eligible = true;
    const onAuth = vi.fn();
    const pending = queue.flush(client, ctxPlayer1, { keepalive: true }, () => eligible, onAuth);
    await Promise.resolve();
    await pending;

    eligible = false;
    resolveSend(new Response('', { status: 403 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onAuth).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('starts every keepalive orphan batch before earlier responses arrive', async () => {
    const backing = createMemoryStorage();
    let failQueue = true;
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
    const queue = new EventQueue({ storage, batchSize: 50 });
    for (let i = 0; i < 51; i += 1) {
      queue.enqueue(
        {
          trackingId: `trk_orphan_${i}`,
          type: 'click',
          at: '2026-10-28T09:20:02.000Z',
          buttonIndex: 0
        },
        ctxPlayer1,
        undefined,
        { onMutexBusy: 'keepaliveOrphan' }
      );
    }
    failQueue = false;

    let resolveFirst!: (value: Response) => void;
    const firstGate = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    let calls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return firstGate;
      return new Response(null, { status: 204 });
    });
    const client = new PopupClient(fetchMock);

    const pending = queue.flush(client, ctxPlayer1, { keepalive: true });
    await Promise.resolve();
    expect(calls).toBe(2);

    resolveFirst(new Response(null, { status: 204 }));
    await pending;
    expect(calls).toBe(2);
  });

  it('reclaims in-flight orphan handoffs during prepareForUnloadFlush', async () => {
    const backing = createMemoryStorage();
    let failQueue = true;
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
    const queue = new EventQueue({ storage });
    const ordinaryGate = new Promise<Response>(() => {});
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => ordinaryGate);
    const client = new PopupClient(fetchMock);
    const click: PopupEvent = {
      trackingId: 'trk_inflight_handoff',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };

    expect(
      queue.enqueue(click, ctxPlayer1, undefined, { onMutexBusy: 'keepaliveOrphan' })
    ).toBe(false);
    failQueue = false;
    void queue.flush(client, ctxPlayer1);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    queue.prepareForUnloadFlush();

    const keepaliveFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const keepaliveClient = new PopupClient(keepaliveFetch);
    void queue.flush(keepaliveClient, ctxPlayer1, { keepalive: true });
    await vi.waitFor(() => {
      expect(keepaliveFetch).toHaveBeenCalledTimes(1);
    });
    const body = JSON.parse(keepaliveFetch.mock.calls[0]?.[1]?.body as string) as {
      events: PopupEvent[];
    };
    expect(body.events.some((e) => e.trackingId === 'trk_inflight_handoff')).toBe(true);
  });

  it('stages write-failed enqueue payloads as keepalive orphans during unload preparation', async () => {
    const backing = createMemoryStorage();
    let failQueue = true;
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
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);
    const queue = new EventQueue({ storage });
    const click: PopupEvent = {
      trackingId: 'trk_write_fail',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };

    expect(
      queue.enqueue(click, ctxPlayer1, undefined, { onMutexBusy: 'keepaliveOrphan' })
    ).toBe(false);
    failQueue = false;

    await queue.flush(client, ctxPlayer1, { keepalive: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as { events: PopupEvent[] };
    expect(body.events.some((e) => e.trackingId === 'trk_write_fail')).toBe(true);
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

  it('keeps both events when two queues enqueue into shared storage', () => {
    const shared = createMemoryStorage();
    const queueA = new EventQueue({ storage: shared });
    const queueB = new EventQueue({ storage: shared });

    expect(
      queueA.enqueue(
        { trackingId: 'trk_a', type: 'impression', at: '2026-10-28T09:20:01.000Z' },
        ctxPlayer1
      )
    ).toBe(true);
    expect(
      queueB.enqueue(
        { trackingId: 'trk_b', type: 'click', at: '2026-10-28T09:20:02.000Z', buttonIndex: 0 },
        ctxPlayer1
      )
    ).toBe(true);

    expect(queueA.size).toBe(2);
    const stored = JSON.parse(shared.getItem(EventQueue.QUEUE_KEY)!) as Array<{
      event: PopupEvent;
    }>;
    expect(stored.map((item) => item.event.trackingId).sort()).toEqual(['trk_a', 'trk_b']);
  });

  it('does not drop a concurrent enqueue while removing a flushed batch', async () => {
    const shared = createMemoryStorage();
    const queue = new EventQueue({ storage: shared });
    const concurrent = new EventQueue({ storage: shared });

    queue.enqueue(
      { trackingId: 'trk_flush', type: 'impression', at: '2026-10-28T09:20:01.000Z' },
      ctxPlayer1
    );

    let resolveSend!: (value: Response) => void;
    const sendGate = new Promise<Response>((resolve) => {
      resolveSend = resolve;
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => sendGate);
    const client = new PopupClient(fetchMock);

    const flushPromise = queue.flush(client, ctxPlayer1);
    await Promise.resolve();

    concurrent.enqueue(
      { trackingId: 'trk_alive', type: 'click', at: '2026-10-28T09:20:02.000Z', buttonIndex: 0 },
      ctxPlayer1
    );

    resolveSend(new Response(null, { status: 204 }));
    await flushPromise;

    expect(queue.size).toBe(1);
    const remaining = JSON.parse(shared.getItem(EventQueue.QUEUE_KEY)!) as Array<{
      event: PopupEvent;
    }>;
    expect(remaining.map((item) => item.event.trackingId)).toEqual(['trk_alive']);
  });

  it('stops before later batches once the session is no longer eligible', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage, batchSize: 50 });
    for (let i = 0; i < 51; i++) {
      queue.enqueue(
        { trackingId: `trk_${i}`, type: 'impression', at: '2026-10-28T09:20:01.000Z' },
        ctxPlayer1
      );
    }

    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    let calls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => {
      calls += 1;
      if (calls === 1) return firstResponse;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = new PopupClient(fetchMock);
    let eligible = true;
    const pending = queue.flush(client, ctxPlayer1, undefined, () => eligible);

    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    eligible = false;
    resolveFirst(new Response(null, { status: 204 }));
    await pending;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queue.size).toBe(1);
  });

  it('preserves a concurrent enqueue when keepalive remainder commits sent ids', async () => {
    const storage = createMemoryStorage();
    const queueA = new EventQueue({ storage });
    const queueB = new EventQueue({ storage });
    queueA.enqueue(
      { trackingId: 'trk_inflight', type: 'impression', at: '2026-10-28T09:20:01.000Z' },
      ctxPlayer1
    );

    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveRemainder!: (value: Response) => void;
    const remainderResponse = new Promise<Response>((resolve) => {
      resolveRemainder = resolve;
    });
    let calls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => {
      calls += 1;
      if (calls === 1) return firstResponse;
      if (calls === 2) return remainderResponse;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = new PopupClient(fetchMock);

    const pending = queueA.flush(client, ctxPlayer1);
    queueA.enqueue(
      { trackingId: 'trk_click', type: 'click', at: '2026-10-28T09:20:02.000Z', buttonIndex: 0 },
      ctxPlayer1
    );
    void queueA.flush(client, ctxPlayer1, { keepalive: true });
    expect(queueB.enqueue(
      { trackingId: 'trk_late', type: 'dismiss', at: '2026-10-28T09:20:03.000Z' },
      ctxPlayer1
    )).toBe(true);

    resolveFirst(new Response(null, { status: 204 }));
    await pending;
    resolveRemainder(new Response(null, { status: 204 }));
    await vi.waitFor(() => expect(queueA.size).toBe(1));
    expect(queueB.size).toBe(1);
  });

  it('sends a keepalive remainder immediately when unload overlaps an in-flight post', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    queue.enqueue(
      { trackingId: 'trk_inflight', type: 'impression', at: '2026-10-28T09:20:01.000Z' },
      ctxPlayer1
    );

    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    let calls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => {
      calls += 1;
      if (calls === 1) return firstResponse;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = new PopupClient(fetchMock);

    const pending = queue.flush(client, ctxPlayer1);
    queue.enqueue(
      { trackingId: 'trk_click', type: 'click', at: '2026-10-28T09:20:02.000Z', buttonIndex: 0 },
      ctxPlayer1
    );
    void queue.flush(client, ctxPlayer1, { keepalive: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]?.keepalive).toBe(true);

    resolveFirst(new Response(null, { status: 204 }));
    await pending;
  });

  it('keepalive handoff includes in-flight records when queue storage is memory-only', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    queue.enqueue(
      { trackingId: 'trk_mem_inflight', type: 'click', at: '2026-10-28T09:20:02.000Z', buttonIndex: 0 },
      ctxPlayer1
    );

    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((_, init) => {
      if (fetchMock.mock.calls.length === 1) return firstResponse;
      expect(init?.keepalive).toBe(true);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = new PopupClient(fetchMock);

    const pending = queue.flush(client, ctxPlayer1);
    void queue.flush(client, ctxPlayer1, { keepalive: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveFirst(new Response(null, { status: 204 }));
    await pending;
  });

  it('dispatches every memory-queue keepalive remainder batch before unload returns', async () => {
    vi.useRealTimers();
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage, batchSize: 50 });
    for (let i = 0; i < 51; i += 1) {
      queue.enqueue(
        {
          trackingId: `trk_mem_tail_${i}`,
          type: 'click',
          at: '2026-10-28T09:20:02.000Z',
          buttonIndex: 0
        },
        ctxPlayer1
      );
    }
    expect(queue.size).toBe(51);

    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((_, init) => {
      if (fetchMock.mock.calls.length === 1) return firstResponse;
      expect(init?.keepalive).toBe(true);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = new PopupClient(fetchMock);

    const pending = queue.flush(client, ctxPlayer1);
    void queue.flush(client, ctxPlayer1, { keepalive: true });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const tailBody = JSON.parse(fetchMock.mock.calls[2]?.[1]?.body as string) as {
      events: PopupEvent[];
    };
    expect(tailBody.events).toHaveLength(1);
    expect(tailBody.events[0]?.trackingId).toBe('trk_mem_tail_50');

    resolveFirst(new Response(null, { status: 204 }));
    await pending;
    vi.useFakeTimers();
  });

  it('starts every memory-backed keepalive batch on the initial unload flush', async () => {
    vi.useRealTimers();
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage, batchSize: 50 });
    for (let i = 0; i < 51; i += 1) {
      queue.enqueue(
        {
          trackingId: `trk_init_keep_${i}`,
          type: 'click',
          at: '2026-10-28T09:20:02.000Z',
          buttonIndex: 0
        },
        ctxPlayer1
      );
    }

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((_, init) => {
      expect(init?.keepalive).toBe(true);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = new PopupClient(fetchMock);

    await queue.flush(client, ctxPlayer1, { keepalive: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const sentIds = new Set(
      fetchMock.mock.calls.flatMap((call) => {
        const body = JSON.parse(call[1]?.body as string) as { events: PopupEvent[] };
        return body.events.map((event) => event.trackingId);
      })
    );
    expect(sentIds.size).toBe(51);
    expect(sentIds.has('trk_init_keep_50')).toBe(true);
    vi.useFakeTimers();
  });

  it('delivers write-failed events on an ordinary foreground flush', async () => {
    vi.useRealTimers();
    let failQueue = true;
    const data = new Map<string, string>();
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (failQueue && k === EventQueue.QUEUE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const queue = new EventQueue({ storage });
    const click: PopupEvent = {
      trackingId: 'trk_quota_foreground',
      type: 'click',
      at: '2026-10-28T09:20:05.000Z',
      buttonIndex: 0
    };
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);

    expect(queue.enqueue(click, ctxPlayer1)).toBe(false);
    expect(queue.size).toBe(0);

    await queue.flush(client, ctxPlayer1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as { events: PopupEvent[] };
    expect(body.events.some((event) => event.trackingId === 'trk_quota_foreground')).toBe(true);

    failQueue = false;
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(50);
    expect(queue.enqueue(click, ctxPlayer1)).toBe(false);
  });

  it('schedules debounced flush when enqueue stages a foreground memory event', () => {
    let failQueue = true;
    const data = new Map<string, string>();
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (failQueue && k === EventQueue.QUEUE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      },
      listKeys: (prefix) => [...data.keys()].filter((key) => key.startsWith(prefix))
    };
    const queue = new EventQueue({ storage, debounceMs: 2000 });
    const click: PopupEvent = {
      trackingId: 'trk_quota_debounce',
      type: 'click',
      at: '2026-10-28T09:20:05.000Z',
      buttonIndex: 0
    };
    const client = new PopupClient(vi.fn());
    const flushHint = {
      client,
      owner: { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId },
      resolveContext: () => ctxPlayer1,
      isEligible: () => true
    };
    const scheduleFlushSpy = vi.spyOn(queue, 'scheduleFlushAfterEnqueue');

    expect(queue.enqueue(click, ctxPlayer1, flushHint)).toBe(false);
    expect(scheduleFlushSpy).toHaveBeenCalledTimes(1);
  });

  it('drops persisted duplicates when memory delivery is acknowledged', async () => {
    let failQueue = true;
    const data = new Map<string, string>();
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (failQueue && k === EventQueue.QUEUE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const queue = new EventQueue({ storage });
    const click: PopupEvent = {
      trackingId: 'trk_dup_ack',
      type: 'click',
      at: '2026-10-28T09:20:05.000Z',
      buttonIndex: 0
    };
    expect(queue.enqueue(click, ctxPlayer1)).toBe(false);

    let resolveSend!: (value: Response) => void;
    const sendGate = new Promise<Response>((resolve) => {
      resolveSend = resolve;
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => sendGate);
    const client = new PopupClient(fetchMock);

    const flushPromise = queue.flush(client, ctxPlayer1);
    await Promise.resolve();

    failQueue = false;
    await vi.advanceTimersByTimeAsync(50);
    expect(data.get(EventQueue.QUEUE_KEY)).toBeTruthy();

    resolveSend(new Response(null, { status: 204 }));
    await flushPromise;

    expect(queue.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await queue.flush(client, ctxPlayer1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not restart the delivery debounce on every persistence retry', async () => {
    let failQueue = true;
    const data = new Map<string, string>();
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (failQueue && k === EventQueue.QUEUE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      },
      listKeys: (prefix) => [...data.keys()].filter((key) => key.startsWith(prefix))
    };
    const queue = new EventQueue({ storage, debounceMs: 2000 });
    const click: PopupEvent = {
      trackingId: 'trk_quota_debounce_retry',
      type: 'click',
      at: '2026-10-28T09:20:05.000Z',
      buttonIndex: 0
    };
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);
    const flushHint = {
      client,
      owner: { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId },
      resolveContext: () => ctxPlayer1,
      isEligible: () => true
    };
    const scheduleFlushSpy = vi.spyOn(queue, 'scheduleFlushAfterEnqueue');

    expect(queue.enqueue(click, ctxPlayer1, flushHint)).toBe(false);
    expect(scheduleFlushSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(scheduleFlushSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as { events: PopupEvent[] };
    expect(body.events.some((event) => event.trackingId === 'trk_quota_debounce_retry')).toBe(true);
  });

  it('surfaces a keepalive remainder 401 after the overlapped post succeeds', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    queue.enqueue(
      { trackingId: 'trk_inflight', type: 'impression', at: '2026-10-28T09:20:01.000Z' },
      ctxPlayer1
    );

    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveRemainder!: (value: Response) => void;
    const remainderResponse = new Promise<Response>((resolve) => {
      resolveRemainder = resolve;
    });
    let calls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => {
      calls += 1;
      if (calls === 1) return firstResponse;
      if (calls === 2) return remainderResponse;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = new PopupClient(fetchMock);
    let eligible = true;
    const onAuth = () => {
      eligible = false;
    };

    const pending = queue.flush(client, ctxPlayer1, undefined, () => eligible, onAuth);
    queue.enqueue(
      { trackingId: 'trk_click', type: 'click', at: '2026-10-28T09:20:02.000Z', buttonIndex: 0 },
      ctxPlayer1
    );
    const overlap = queue.flush(client, ctxPlayer1, { keepalive: true }, () => eligible, onAuth);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveFirst(new Response(null, { status: 204 }));
    await pending;
    await overlap;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(eligible).toBe(true);

    resolveRemainder(new Response('', { status: 403 }));
    await vi.advanceTimersByTimeAsync(0);

    expect(eligible).toBe(false);
    expect(queue.size).toBe(1);
    await queue.flush(client, ctxPlayer1, undefined, () => eligible, onAuth);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ignores a keepalive remainder auth failure once a replacement token is pending', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    queue.enqueue(
      { trackingId: 'trk_inflight', type: 'impression', at: '2026-10-28T09:20:01.000Z' },
      ctxPlayer1
    );

    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveRemainder!: (value: Response) => void;
    const remainderResponse = new Promise<Response>((resolve) => {
      resolveRemainder = resolve;
    });
    const tokens: string[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((_url, init) => {
      const headers = init?.headers as Record<string, string>;
      tokens.push(headers['x-player-token']!);
      if (tokens.length === 1) return firstResponse;
      if (tokens.length === 2) return remainderResponse;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = new PopupClient(fetchMock);
    const failures: number[] = [];
    const onAuth = (error: PopupHttpError) => {
      failures.push(error.status);
    };

    const pending = queue.flush(client, ctxPlayer1, undefined, undefined, onAuth);
    queue.enqueue(
      { trackingId: 'trk_click', type: 'click', at: '2026-10-28T09:20:02.000Z', buttonIndex: 0 },
      ctxPlayer1
    );
    const overlap = queue.flush(client, ctxPlayer1, { keepalive: true }, undefined, onAuth);
    const refreshed = { ...ctxPlayer1, playerToken: 'tok1-refreshed' };
    const replacement = queue.flush(client, refreshed, undefined, undefined, onAuth);

    resolveRemainder(new Response('', { status: 403 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(failures).toEqual([]);

    resolveFirst(new Response(null, { status: 204 }));
    await pending;
    await overlap;
    await replacement;

    expect(failures).toEqual([]);
    expect(tokens).toEqual(['tok1', 'tok1', 'tok1-refreshed']);
    expect(queue.size).toBe(0);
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

  it('allows a later eligible flush after a skipped ineligible idle flush', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);

    await queue.flush(client, ctxPlayer1, undefined, () => false);
    queue.enqueue(
      {
        trackingId: 'trk_after_ineligible',
        type: 'click',
        at: '2026-10-28T09:20:02.000Z',
        buttonIndex: 0
      },
      ctxPlayer1
    );
    await queue.flush(client, ctxPlayer1);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as { events: PopupEvent[] };
    expect(body.events.some((event) => event.trackingId === 'trk_after_ineligible')).toBe(true);
  });

  it('ignores auth failure from a pending flush when the ingest endpoint changes', async () => {
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage });
    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const urls: string[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((url) => {
      urls.push(String(url));
      if (urls.length === 1) return firstResponse;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = new PopupClient(fetchMock);
    const ctxNew = { ...ctxPlayer1, baseUrl: 'https://staging.optikpi.com/apigw' };

    queue.enqueue(
      { trackingId: 'trk_endpoint', type: 'click', at: '2026-10-28T09:20:02.000Z', buttonIndex: 0 },
      ctxPlayer1
    );

    const firstFlush = queue.flush(client, ctxPlayer1);
    const endpointFlush = queue.flush(client, ctxNew);

    resolveFirst(new Response('', { status: 403 }));
    await expect(firstFlush).resolves.toBeUndefined();
    await expect(endpointFlush).resolves.toBeUndefined();
    expect(queue.size).toBe(0);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('staging.optikpi.com');
  });
});

describe('storage lock resilience', () => {
  it('still enqueues when the mutex setItem throws (quota / unavailable)', () => {
    const data = new Map<string, string>();
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (k === 'optikpi_inapp.lock') {
          throw new DOMException('QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const queue = new EventQueue({ storage });
    expect(() =>
      queue.enqueue(
        { trackingId: 'trk_quota', type: 'impression', at: '2026-10-28T09:20:01.000Z' },
        ctxPlayer1
      )
    ).not.toThrow();
    expect(queue.size).toBe(1);
  });

  it('forwards onAuthFailure when a debounced flush receives 403', async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage, debounceMs: 2000 });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('', { status: 403 }));
    const client = new PopupClient(fetchMock);
    let authNotified = false;
    queue.enqueue(
      { trackingId: 'trk_auth_debounce', type: 'dismiss', at: '2026-10-28T09:20:01.000Z' },
      ctxPlayer1
    );
    queue.scheduleFlush(client, ctxPlayer1, () => {
      authNotified = true;
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalled();
    expect(authNotified).toBe(true);
    vi.useRealTimers();
  });

  it('skips a scheduled flush when isEligible returns false after auth pause', async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const queue = new EventQueue({ storage, debounceMs: 2000 });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);

    queue.enqueue(
      { trackingId: 'trk_paused', type: 'dismiss', at: '2026-10-28T09:20:01.000Z' },
      ctxPlayer1
    );
    let eligible = true;
    queue.scheduleFlush(client, ctxPlayer1, undefined, () => eligible);

    eligible = false;
    await vi.advanceTimersByTimeAsync(2100);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(queue.size).toBe(1);
    vi.useRealTimers();
  });
});

describe('ShownStore cross-tab sync', () => {
  it('sees IDs written by another store instance on the same storage', () => {
    const shared = createMemoryStorage();
    const tabA = new ShownStore(shared);
    const tabB = new ShownStore(shared);

    tabA.markShown('pop_a');
    expect(tabB.has('pop_a')).toBe(true);

    // Simulate another tab writing storage directly (stale in-memory cache must not win).
    shared.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_a', 'pop_b']));
    expect(tabA.has('pop_b')).toBe(true);

    tabA.markShown('pop_c');
    const stored = JSON.parse(shared.getItem(ShownStore.STORAGE_KEY)!) as string[];
    expect(stored).toEqual(expect.arrayContaining(['pop_a', 'pop_b', 'pop_c']));
    expect(stored).not.toEqual(['pop_c']);

    tabA.dispose();
    tabB.dispose();
  });

  it('lets only one tab claim a popup id', () => {
    const shared = createMemoryStorage();
    const tabA = new ShownStore(shared);
    const tabB = new ShownStore(shared);

    expect(tabA.claimShown('pop_once')).toBe('won');
    expect(tabB.claimShown('pop_once')).toBe('lost');
    expect(tabB.has('pop_once')).toBe(true);

    tabA.dispose();
    tabB.dispose();
  });

  it('invalidates cache when a storage event reports shown-key changes', () => {
    const shared = createMemoryStorage();
    const store = new ShownStore(shared);
    expect(store.has('warm')).toBe(false);

    shared.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['from_other_tab']));
    globalThis.dispatchEvent(
      new StorageEvent('storage', {
        key: ShownStore.STORAGE_KEY,
        newValue: JSON.stringify(['from_other_tab'])
      })
    );

    expect(store.has('from_other_tab')).toBe(true);
    store.dispose();
  });

  it('sends restored orphans on an ordinary flush after keepalive recovery', async () => {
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
    const queue = new EventQueue({ storage });
    queue.enqueue(
      { trackingId: 'trk_imp', type: 'impression', at: '2026-10-28T09:20:01.000Z' },
      ctxPlayer1
    );
    lockBusy = true;
    queue.enqueue(
      {
        trackingId: 'trk_click',
        type: 'click',
        at: '2026-10-28T09:20:02.000Z',
        buttonIndex: 0
      },
      ctxPlayer1
    );
    queue.prepareForUnloadFlush();

    let calls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new Error('offline');
      return new Response(null, { status: 204 });
    });
    const client = new PopupClient(fetchMock);

    await queue.flush(client, ctxPlayer1, { keepalive: true });
    await queue.flush(client, ctxPlayer1);
    const sentClick = fetchMock.mock.calls.some((call) => {
      const body = JSON.parse(call[1]?.body as string) as { events: PopupEvent[] };
      return body.events.some((e) => e.type === 'click');
    });
    expect(sentClick).toBe(true);
  });

  it('does not acquire the mutex while another tab holds an active lock', () => {
    const backing = createMemoryStorage();
    backing.setItem('optikpi_inapp.lock', `${Date.now()}-other-tab`);
    const queue = new EventQueue({ storage: backing });
    expect(
      queue.enqueue(
        {
          trackingId: 'trk_blocked',
          type: 'click',
          at: '2026-10-28T09:20:02.000Z',
          buttonIndex: 0
        },
        ctxPlayer1
      )
    ).toBe(false);
    expect(queue.size).toBe(0);
  });

  it('does not let a busy mutex fall through into a second claim', () => {
    const data = new Map<string, string>();
    let tabB: ShownStore;
    let started = false;
    let lostClaim: ShownClaimResult | undefined;
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        data.set(k, v);
        if (!started && k === `${ShownStore.STORAGE_KEY}.claim`) {
          started = true;
          lostClaim = tabB.claimShown('pop_once');
        }
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const tabA = new ShownStore(storage);
    tabB = new ShownStore(storage);

    expect(tabA.claimShown('pop_once')).toBe('won');
    expect(lostClaim).toBe('contended');
    expect(tabB.claimShown('pop_once')).toBe('lost');
    const stored = JSON.parse(storage.getItem(ShownStore.STORAGE_KEY)!) as string[];
    expect(stored).toEqual(['pop_once']);

    tabA.dispose();
    tabB.dispose();
  });

  it('rolls back a shown id when the claim is lost before commit', () => {
    const data = new Map<string, string>();
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (k === ShownStore.STORAGE_KEY) {
          data.set(`${ShownStore.STORAGE_KEY}.claim`, `${Date.now()}-intruder`);
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const store = new ShownStore(storage);

    expect(store.claimShown('pop_race')).toBe('contended');
    expect(storage.getItem(ShownStore.STORAGE_KEY) ?? '').not.toContain('pop_race');
    expect(store.has('pop_race')).toBe(false);
    store.dispose();
  });

  it('cancels a stale release retry when the same popup is claimed again', async () => {
    vi.useFakeTimers();
    const data = new Map<string, string>();
    let failShownWrite = false;
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (failShownWrite && k === ShownStore.STORAGE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const store = new ShownStore(storage);

    failShownWrite = true;
    expect(store.claimShown('pop_reclaim')).toBe('won');
    expect(data.has(ShownStore.STORAGE_KEY)).toBe(false);

    store.releaseShown('pop_reclaim');

    failShownWrite = false;
    expect(store.claimShown('pop_reclaim')).toBe('won');
    expect(data.get(ShownStore.STORAGE_KEY) ?? '').toContain('pop_reclaim');

    await vi.advanceTimersByTimeAsync(50);
    expect(data.get(ShownStore.STORAGE_KEY) ?? '').toContain('pop_reclaim');
    expect(store.has('pop_reclaim')).toBe(true);
    store.dispose();
    vi.useRealTimers();
  });

  it('retries releaseShown when persisting the removal fails', async () => {
    vi.useFakeTimers();
    const data = new Map<string, string>();
    let failShownWrite = false;
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (failShownWrite && k === ShownStore.STORAGE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const store = new ShownStore(storage);

    expect(store.claimShown('pop_rel')).toBe('won');
    expect(store.has('pop_rel')).toBe(true);

    failShownWrite = true;
    store.releaseShown('pop_rel');
    expect(data.get(ShownStore.STORAGE_KEY) ?? '').toContain('pop_rel');

    failShownWrite = false;
    await vi.advanceTimersByTimeAsync(50);
    expect(data.get(ShownStore.STORAGE_KEY) ?? '').not.toContain('pop_rel');
    expect(store.claimShown('pop_rel')).toBe('won');
    store.dispose();
    vi.useRealTimers();
  });

  it('clears rollback intents with no shown row so a new claim survives has()', async () => {
    vi.useFakeTimers();
    const data = new Map<string, string>();
    let failShownWrite = false;
    let lockBusy = false;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return data.get(k) ?? null;
      },
      setItem: (k, v) => {
        if (failShownWrite && k === ShownStore.STORAGE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };

    const storeA = new ShownStore(storage);
    failShownWrite = true;
    expect(storeA.claimShown('pop_orphan_intent')).toBe('won');
    failShownWrite = false;

    lockBusy = true;
    storeA.releaseShown('pop_orphan_intent');
    expect(data.get(`${ShownStore.RELEASE_INTENTS_KEY}.pop_orphan_intent`)).toBe('1');
    expect(data.has(ShownStore.STORAGE_KEY)).toBe(false);

    lockBusy = false;
    const storeB = new ShownStore(storage);
    expect(storeB.claimShown('pop_orphan_intent')).toBe('won');
    expect(data.get(ShownStore.STORAGE_KEY) ?? '').toContain('pop_orphan_intent');

    const storeC = new ShownStore(storage);
    expect(storeC.has('pop_orphan_intent')).toBe(true);
    expect(storeC.claimShown('pop_orphan_intent')).toBe('lost');
    storeA.dispose();
    storeB.dispose();
    storeC.dispose();
    vi.useRealTimers();
  });

  it('keeps a session claim when persisting the shown id fails', () => {
    const data = new Map<string, string>();
    const storage: StorageAdapter = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (k === ShownStore.STORAGE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const store = new ShownStore(storage);

    expect(store.claimShown('pop_quota')).toBe('won');
    expect(store.has('pop_quota')).toBe(true);
    expect(store.claimShown('pop_quota')).toBe('lost');
    expect(data.has(ShownStore.STORAGE_KEY)).toBe(false);

    store.releaseShown('pop_quota');
    expect(store.has('pop_quota')).toBe(false);
    expect(store.claimShown('pop_quota')).toBe('won');
    store.dispose();
  });

  it('keeps every id for popups that never expire instead of truncating by count', () => {
    const shared = createMemoryStorage();
    const store = new ShownStore(shared);
    for (let i = 0; i < 600; i++) {
      expect(store.claimShown(`id-${i}`)).toBe('won');
    }
    const stored = JSON.parse(shared.getItem(ShownStore.STORAGE_KEY)!) as unknown[];
    expect(stored.length).toBe(600);
    expect(store.has('id-0')).toBe(true);
    store.dispose();
  });

  it('does not persist shown-id pruning while the storage mutex is busy', () => {
    let nowMs = 1_000_000;
    const backing = createMemoryStorage();
    const writer = new ShownStore(backing, { now: () => nowMs });
    writer.markShown('stale', new Date(nowMs + 1_000));
    writer.markShown('keep');
    nowMs += 2_000;
    nowMs += ShownStore.EXPIRY_GRACE_MS;

    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock') return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const reader = new ShownStore(storage, { now: () => nowMs });

    expect(reader.has('stale')).toBe(false);
    expect(reader.has('keep')).toBe(true);
    const stored = backing.getItem(ShownStore.STORAGE_KEY) ?? '';
    expect(stored).toContain('keep');
    expect(stored).toContain('stale');

    writer.dispose();
    reader.dispose();
  });

  it('does not erase a new claim when another store prunes expired ids on has()', () => {
    let nowMs = 1_000_000;
    const shared = createMemoryStorage();
    const tabA = new ShownStore(shared, { now: () => nowMs });
    const tabB = new ShownStore(shared, { now: () => nowMs });

    tabA.markShown('old-expired', new Date(nowMs + 1_000));
    nowMs += 2_000;
    expect(tabB.has('old-expired')).toBe(true);
    nowMs += ShownStore.EXPIRY_GRACE_MS;
    expect(tabB.has('old-expired')).toBe(false);

    expect(tabA.claimShown('pop_new', new Date(nowMs + 60_000))).toBe('won');

    expect(tabB.has('pop_new')).toBe(true);
    expect(tabA.claimShown('pop_new')).toBe('lost');

    tabA.dispose();
    tabB.dispose();
  });

  it('drops expired ids after the grace period', () => {
    let nowMs = 1_000_000;
    const shared = createMemoryStorage();
    const store = new ShownStore(shared, { now: () => nowMs });

    store.markShown('short', new Date(nowMs + 1_000));
    store.markShown('forever');
    expect(store.has('short')).toBe(true);
    expect(store.has('forever')).toBe(true);

    nowMs += 2_000;
    expect(store.has('short')).toBe(true);

    nowMs += ShownStore.EXPIRY_GRACE_MS;
    expect(store.has('short')).toBe(false);
    expect(store.has('forever')).toBe(true);

    const stored = JSON.parse(shared.getItem(ShownStore.STORAGE_KEY)!) as unknown[];
    expect(stored).toEqual(['forever']);
    store.dispose();
  });

  it('restores keepalive orphans when a mixed keepalive POST fails', async () => {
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
    const queue = new EventQueue({ storage });
    queue.enqueue(
      { trackingId: 'trk_imp', type: 'impression', at: '2026-10-28T09:20:01.000Z' },
      ctxPlayer1
    );

    lockBusy = true;
    expect(
      queue.enqueue(
        {
          trackingId: 'trk_click',
          type: 'click',
          at: '2026-10-28T09:20:02.000Z',
          buttonIndex: 0
        },
        ctxPlayer1
      )
    ).toBe(false);
    queue.prepareForUnloadFlush();

    let calls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new Error('offline');
      return new Response(null, { status: 204 });
    });
    const client = new PopupClient(fetchMock);

    await queue.flush(client, ctxPlayer1, { keepalive: true });
    await queue.flush(client, ctxPlayer1, { keepalive: true });

    expect(calls).toBe(3);
    const clickBody = fetchMock.mock.calls
      .map((call) => JSON.parse(call[1]?.body as string) as { events: PopupEvent[] })
      .find((body) => body.events.some((e) => e.type === 'click'));
    expect(clickBody).toBeDefined();
  });

  it('persists deferred events during prepareForUnloadFlush even when send is ineligible', async () => {
    const backing = createMemoryStorage();
    let lockBusy = true;
    let lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);
    const queue = new EventQueue({ storage });
    const clickP1: PopupEvent = {
      trackingId: 'trk_p1',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };

    expect(
      queue.enqueue(clickP1, ctxPlayer1, {
        client,
        owner: { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId },
        resolveContext: () => ctxPlayer1,
        isEligible: () => false
      })
    ).toBe(false);

    lockBusy = false;
    queue.prepareForUnloadFlush();
    expect(queue.size).toBe(1);
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').toContain('trk_p1:click');
  });

  it('retains deferred enqueue retries across unload prepare when the mutex stays busy', async () => {
    const backing = createMemoryStorage();
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const queue = new EventQueue({ storage });
    const click: PopupEvent = {
      trackingId: 'trk_still_busy',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };

    expect(queue.enqueue(click, ctxPlayer1)).toBe(false);
    queue.prepareForUnloadFlush();
    expect(queue.size).toBe(0);
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').not.toContain('trk_still_busy:click');

    lockBusy = false;
    queue.prepareForUnloadFlush();
    expect(queue.size).toBe(1);
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').toContain('trk_still_busy:click');
  });

  it('persists deferred enqueues without a flush hint during prepareForUnloadFlush', async () => {
    const backing = createMemoryStorage();
    let lockBusy = true;
    let lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const queue = new EventQueue({ storage });
    const click: PopupEvent = {
      trackingId: 'trk_no_hint',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };

    expect(queue.enqueue(click, ctxPlayer1)).toBe(false);
    lockBusy = false;
    queue.prepareForUnloadFlush();

    expect(queue.size).toBe(1);
    expect(backing.getItem(EventQueue.TRACKED_KEY) ?? '').toContain('trk_no_hint:click');
  });

  it('includes deferred enqueue payloads in keepalive flush on unload', async () => {
    const backing = createMemoryStorage();
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);
    const queue = new EventQueue({ storage });
    const click: PopupEvent = {
      trackingId: 'trk_unload',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };

    expect(
      queue.enqueue(click, ctxPlayer1, {
        client,
        owner: { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId },
        resolveContext: () => ctxPlayer1,
        isEligible: () => true
      })
    ).toBe(false);
    expect(queue.size).toBe(0);

    queue.prepareForUnloadFlush();
    await queue.flush(client, ctxPlayer1, { keepalive: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as {
      events: PopupEvent[];
    };
    expect(body.events.some((e) => e.type === 'click' && e.trackingId === 'trk_unload')).toBe(true);
  });

  it('schedules flush when a deferred enqueue eventually succeeds', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);
    const queue = new EventQueue({ storage, debounceMs: 2000 });
    const click: PopupEvent = {
      trackingId: 'trk_deferred_flush',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };

    expect(
      queue.enqueue(click, ctxPlayer1, {
        client,
        owner: { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId },
        resolveContext: () => ctxPlayer1,
        isEligible: () => true
      })
    ).toBe(false);

    lockBusy = false;
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('rebinds flush context when a deferred enqueue succeeds after token refresh', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    let activeContext: RequestContext = ctxPlayer1;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new PopupClient(fetchMock);
    const queue = new EventQueue({ storage, debounceMs: 2000 });
    const click: PopupEvent = {
      trackingId: 'trk_rebind',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };

    expect(
      queue.enqueue(click, ctxPlayer1, {
        client,
        owner: { workspaceId: ctxPlayer1.workspaceId, playerId: ctxPlayer1.playerId },
        resolveContext: () => activeContext,
        isEligible: () => true
      })
    ).toBe(false);

    activeContext = { ...ctxPlayer1, playerToken: 'tok-refreshed' };
    lockBusy = false;
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers['x-player-token']).toBe('tok-refreshed');
    vi.useRealTimers();
  });

  it('retries enqueue after the storage mutex is busy instead of writing unlocked', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const queue = new EventQueue({ storage });
    const click: PopupEvent = {
      trackingId: 'trk_busy',
      type: 'click',
      at: '2026-10-28T09:20:02.000Z',
      buttonIndex: 0
    };

    expect(queue.enqueue(click, ctxPlayer1)).toBe(false);
    expect(queue.size).toBe(0);

    lockBusy = false;
    await vi.advanceTimersByTimeAsync(50);
    expect(queue.size).toBe(1);
    vi.useRealTimers();
  });

  it('clears in-flight ids when queue cleanup cannot acquire the mutex', async () => {
    const backing = createMemoryStorage();
    let lockBusy = false;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return;
        backing.setItem(k, v);
      },
      removeItem: (k) => backing.removeItem(k)
    };
    const queue = new EventQueue({ storage });
    queue.enqueue(
      { trackingId: 'trk_stuck', type: 'impression', at: '2026-10-28T09:20:01.000Z' },
      ctxPlayer1
    );
    expect(queue.size).toBe(1);

    let sendCount = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      sendCount += 1;
      if (sendCount === 1) lockBusy = true;
      return new Response(null, { status: 204 });
    });
    const client = new PopupClient(fetchMock);

    await expect(queue.flush(client, ctxPlayer1)).resolves.toBeUndefined();
    expect(queue.size).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    lockBusy = false;
    await queue.flush(client, ctxPlayer1);
    expect(queue.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('wins claim after has() hid an id with a durable release intent while the mutex was busy', () => {
    const backing = createMemoryStorage();
    backing.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_reopen']));
    backing.setItem(ShownStore.RELEASE_INTENTS_KEY, JSON.stringify(['pop_reopen']));
    backing.setItem(`${ShownStore.RELEASE_INTENTS_KEY}.pop_reopen`, '1');
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const store = new ShownStore(storage);
    expect(store.has('pop_reopen')).toBe(false);
    lockBusy = false;
    expect(store.claimShown('pop_reopen')).toBe('won');
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').toContain('pop_reopen');
    expect(backing.getItem(ShownStore.RELEASE_INTENTS_KEY) ?? '').toBe('');
    store.dispose();
  });

  it('keeps release intents when rollback shown storage write fails', () => {
    const backing = createMemoryStorage();
    backing.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_keep']));
    backing.setItem(ShownStore.RELEASE_INTENTS_KEY, JSON.stringify(['pop_keep']));
    backing.setItem(`${ShownStore.RELEASE_INTENTS_KEY}.pop_keep`, '1');
    let failShownWrite = true;
    const storage: StorageAdapter = {
      getItem: (k) => backing.getItem(k),
      setItem: (k, v) => {
        if (failShownWrite && k === ShownStore.STORAGE_KEY) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        backing.setItem(k, v);
      },
      removeItem: (k) => backing.removeItem(k),
      listKeys: (prefix) => [...backing.listKeys!(prefix)]
    };

    const store = new ShownStore(storage);
    expect(store.has('pop_keep')).toBe(true);
    expect(backing.getItem(`${ShownStore.RELEASE_INTENTS_KEY}.pop_keep`)).toBe('1');

    failShownWrite = false;
    expect(store.has('pop_keep')).toBe(false);
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').not.toContain('pop_keep');
    expect(backing.getItem(`${ShownStore.RELEASE_INTENTS_KEY}.pop_keep`)).toBeNull();
    store.dispose();
  });

  it('preserves a foreign release intent when claimShown loses', () => {
    const backing = createMemoryStorage();
    backing.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_rival']));

    const claimant = new ShownStore(backing);
    expect(claimant.claimShown('pop_rival')).toBe('lost');

    backing.setItem(ShownStore.RELEASE_INTENTS_KEY, JSON.stringify(['pop_rival']));
    backing.setItem(`${ShownStore.RELEASE_INTENTS_KEY}.pop_rival`, '1');

    const consumer = new ShownStore(backing);
    expect(consumer.has('pop_rival')).toBe(false);
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').not.toContain('pop_rival');
    claimant.dispose();
    consumer.dispose();
  });

  it('ignores manifest-only release intents after the per-id record was consumed', () => {
    const backing = createMemoryStorage();
    backing.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_ghost']));
    backing.setItem(ShownStore.RELEASE_INTENTS_KEY, JSON.stringify(['pop_ghost']));

    const store = new ShownStore(backing);
    expect(store.has('pop_ghost')).toBe(true);
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').toContain('pop_ghost');
    expect(store.claimShown('pop_ghost')).toBe('lost');
    store.dispose();
  });

  it('merges concurrent release intents via independent per-id records', () => {
    const backing = createMemoryStorage();
    backing.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_a', 'pop_b']));
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k),
      listKeys: (prefix) => [...backing.listKeys!(prefix)]
    };
    const storeA = new ShownStore(storage);
    const storeB = new ShownStore(storage);
    storeA.releaseShown('pop_a');
    storeB.releaseShown('pop_b');
    // A losing manifest race must not discard the other tab's per-id release record.
    backing.setItem(ShownStore.RELEASE_INTENTS_KEY, JSON.stringify(['pop_b']));

    storeA.dispose();
    storeB.dispose();
    lockBusy = false;

    const reopened = new ShownStore(storage);
    expect(reopened.has('pop_a')).toBe(false);
    expect(reopened.has('pop_b')).toBe(false);
    expect(reopened.claimShown('pop_a')).toBe('won');
    expect(reopened.claimShown('pop_b')).toBe('won');
    reopened.dispose();
  });

  it('clears only release intents from the consumed snapshot', () => {
    const backing = createMemoryStorage();
    backing.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_a', 'pop_b']));
    backing.setItem(ShownStore.RELEASE_INTENTS_KEY, JSON.stringify(['pop_a']));
    backing.setItem(`${ShownStore.RELEASE_INTENTS_KEY}.pop_a`, '1');

    const popBRecordKey = `${ShownStore.RELEASE_INTENTS_KEY}.pop_b`;
    const originalRemove = backing.removeItem.bind(backing);
    backing.removeItem = (key) => {
      if (key === `${ShownStore.RELEASE_INTENTS_KEY}.pop_a`) {
        backing.setItem(popBRecordKey, '1');
      }
      originalRemove(key);
    };

    const store = new ShownStore(backing);
    expect(store.has('pop_a')).toBe(false);
    expect(store.has('pop_b')).toBe(false);
    expect(store.claimShown('pop_b')).toBe('won');
    expect(backing.getItem(popBRecordKey)).toBeNull();
    store.dispose();
  });

  it('applies a durable release intent after teardown when the mutex blocked release', () => {
    const backing = createMemoryStorage();
    backing.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_intent']));
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const store = new ShownStore(storage);
    expect(store.has('pop_intent')).toBe(true);

    store.releaseShown('pop_intent');
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').toContain('pop_intent');
    expect(backing.getItem(ShownStore.RELEASE_INTENTS_KEY) ?? '').toContain('pop_intent');

    store.dispose();
    lockBusy = false;
    const reopened = new ShownStore(storage);
    expect(reopened.has('pop_intent')).toBe(false);
    expect(reopened.claimShown('pop_intent')).toBe('won');
    reopened.dispose();
  });

  it('does not let a stale deferred release erase a newer shown claim', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    backing.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_stale_release']));
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };

    const storeA = new ShownStore(storage);
    storeA.releaseShown('pop_stale_release');
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').toContain('pop_stale_release');

    lockBusy = false;
    const storeB = new ShownStore(storage);
    expect(storeB.claimShown('pop_stale_release')).toBe('won');
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').toContain('pop_stale_release');

    await vi.advanceTimersByTimeAsync(50);
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').toContain('pop_stale_release');
    storeA.dispose();
    storeB.dispose();
    vi.useRealTimers();
  });

  it('keeps separate staged BFCache finalizations for different players', () => {
    const backing = createMemoryStorage();
    const store = new ShownStore(backing);
    store.stageBfcacheEarnedImpression({
      workspaceId: 'w1',
      playerId: 'player_a',
      apiKey: 'key',
      baseUrl: 'https://dev.optikpi.com/apigw',
      playerToken: 'token_a',
      earnedImpressionAt: '2026-10-29T10:00:00.000Z',
      popup: {
        id: 'pop_a',
        trackingId: 'trk_a',
        createdAt: '2026-10-29T10:00:00Z',
        content: { version: 1, layout: 'modal', size: 'md', title: 'A' }
      }
    });
    store.stageBfcacheEarnedImpression({
      workspaceId: 'w1',
      playerId: 'player_b',
      apiKey: 'key',
      baseUrl: 'https://dev.optikpi.com/apigw',
      playerToken: 'token_b',
      earnedImpressionAt: '2026-10-29T10:01:00.000Z',
      popup: {
        id: 'pop_b',
        trackingId: 'trk_b',
        createdAt: '2026-10-29T10:00:00Z',
        content: { version: 1, layout: 'modal', size: 'md', title: 'B' }
      }
    });

    expect(store.readStagedBfcacheEarnedImpression('w1', 'player_a')?.popup.id).toBe('pop_a');
    expect(store.readStagedBfcacheEarnedImpression('w1', 'player_b')?.popup.id).toBe('pop_b');
    store.clearStagedBfcacheEarnedImpression({
      workspaceId: 'w1',
      playerId: 'player_b',
      popupId: 'pop_b'
    });
    expect(store.readStagedBfcacheEarnedImpression('w1', 'player_a')?.popup.id).toBe('pop_a');
    expect(store.readStagedBfcacheEarnedImpression('w1', 'player_b')).toBeNull();
    store.dispose();
  });

  it('retries releaseShown when the release intent could not be published', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    backing.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_intent_retry']));
    let lockBusy = true;
    let failIntentWrite = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => {
        if (failIntentWrite && k.startsWith(ShownStore.RELEASE_INTENTS_KEY)) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        backing.setItem(k, v);
      },
      removeItem: (k) => backing.removeItem(k)
    };
    const store = new ShownStore(storage);
    expect(store.has('pop_intent_retry')).toBe(true);

    store.releaseShown('pop_intent_retry');
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').toContain('pop_intent_retry');
    expect(backing.getItem(`${ShownStore.RELEASE_INTENTS_KEY}.pop_intent_retry`)).toBeNull();

    lockBusy = false;
    failIntentWrite = false;
    await vi.advanceTimersByTimeAsync(50);
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').not.toContain('pop_intent_retry');

    const reopened = new ShownStore(storage);
    expect(reopened.has('pop_intent_retry')).toBe(false);
    expect(reopened.claimShown('pop_intent_retry')).toBe('won');
    store.dispose();
    reopened.dispose();
    vi.useRealTimers();
  });

  it('retries releaseShown when the storage mutex is busy', async () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    backing.setItem(ShownStore.STORAGE_KEY, JSON.stringify(['pop_release']));
    let lockBusy = true;
    const lockHeldAt = Date.now();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock' && lockBusy) return `${lockHeldAt}-busy`;
        return backing.getItem(k);
      },
      setItem: (k, v) => backing.setItem(k, v),
      removeItem: (k) => backing.removeItem(k)
    };
    const store = new ShownStore(storage);
    expect(store.has('pop_release')).toBe(true);

    store.releaseShown('pop_release');
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').toContain('pop_release');

    lockBusy = false;
    await vi.advanceTimersByTimeAsync(50);
    expect(backing.getItem(ShownStore.STORAGE_KEY) ?? '').not.toContain('pop_release');
    expect(store.has('pop_release')).toBe(false);
    store.dispose();
    vi.useRealTimers();
  });

  it('reports contention when the shared mutex is busy and does not store the id', () => {
    const data = new Map<string, string>();
    const storage: StorageAdapter = {
      getItem: (k) => {
        if (k === 'optikpi_inapp.lock') return `${Date.now()}-other-tab`;
        return data.get(k) ?? null;
      },
      setItem: (k, v) => {
        if (k === 'optikpi_inapp.lock') return;
        data.set(k, v);
      },
      removeItem: (k) => {
        data.delete(k);
      }
    };
    const store = new ShownStore(storage);

    expect(store.claimShown('pop_busy')).toBe('contended');
    expect(store.has('pop_busy')).toBe(false);
    expect(data.get(ShownStore.STORAGE_KEY) ?? '').not.toContain('pop_busy');
    store.dispose();
  });
});
