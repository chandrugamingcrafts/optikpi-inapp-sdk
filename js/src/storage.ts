import { PopupClient, PopupHttpError, type SendEventsOptions } from './client';
import { logDebug } from './log';
import type { PopupEvent, RequestContext } from './types';

export interface StorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

class MemoryStorage implements StorageAdapter {
  private readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

export function createSafeStorage(preferred?: StorageAdapter): StorageAdapter {
  if (preferred) return preferred;
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      const testKey = 'optikpi_inapp.__test__';
      globalThis.localStorage.setItem(testKey, '1');
      globalThis.localStorage.removeItem(testKey);
      return globalThis.localStorage;
    }
  } catch {
    // Fall back to in-memory storage when localStorage is unavailable or blocked.
  }
  return new MemoryStorage();
}

function readJsonArray<T>(storage: StorageAdapter, key: string): T[] {
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function writeJsonArray(storage: StorageAdapter, key: string, items: unknown[]): void {
  try {
    storage.setItem(key, JSON.stringify(items));
  } catch {
    // Ignore storage quota or serialization errors.
  }
}

export class ShownStore {
  static readonly STORAGE_KEY = 'optikpi_inapp.shown';
  static readonly MAX_IDS = 500;

  private readonly storage: StorageAdapter;
  private cache: Set<string> | null = null;

  constructor(storage?: StorageAdapter) {
    this.storage = createSafeStorage(storage);
  }

  private load(): Set<string> {
    if (this.cache) return this.cache;
    const raw = readJsonArray<unknown>(this.storage, ShownStore.STORAGE_KEY);
    const ids = raw.filter((item): item is string => typeof item === 'string' && item.length > 0);
    this.cache = new Set(ids);
    return this.cache;
  }

  has(id: string): boolean {
    return this.load().has(id);
  }

  markShown(id: string): void {
    const set = this.load();
    if (set.has(id)) return;
    set.add(id);
    const list = Array.from(set);
    const trimmed =
      list.length > ShownStore.MAX_IDS ? list.slice(list.length - ShownStore.MAX_IDS) : list;
    this.cache = new Set(trimmed);
    writeJsonArray(this.storage, ShownStore.STORAGE_KEY, trimmed);
  }

  clearCache(): void {
    this.cache = null;
  }
}

type QueuedRecord = {
  id: string;
  workspaceId: string;
  playerId: string;
  event: PopupEvent;
};

function isValidQueuedRecord(value: unknown): value is QueuedRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (
    typeof r.id !== 'string' ||
    typeof r.workspaceId !== 'string' ||
    typeof r.playerId !== 'string' ||
    typeof r.event !== 'object' ||
    r.event === null
  ) {
    return false;
  }
  const ev = r.event as Record<string, unknown>;
  return (
    typeof ev.trackingId === 'string' &&
    (ev.type === 'impression' || ev.type === 'click' || ev.type === 'dismiss') &&
    typeof ev.at === 'string'
  );
}

export type EventQueueOptions = {
  storage?: StorageAdapter;
  batchSize?: number;
  debounceMs?: number;
  maxQueued?: number;
  maxTracked?: number;
};

type FlushRequest = {
  client: PopupClient;
  context: RequestContext;
  options?: SendEventsOptions;
};

export class EventQueue {
  static readonly QUEUE_KEY = 'optikpi_inapp.events';
  static readonly TRACKED_KEY = 'optikpi_inapp.tracked';
  static readonly DEFAULT_BATCH_SIZE = 50;
  static readonly DEFAULT_DEBOUNCE_MS = 2000;
  static readonly DEFAULT_MAX_QUEUED = 500;
  static readonly DEFAULT_MAX_TRACKED = 2000;

  private readonly storage: StorageAdapter;
  private readonly batchSize: number;
  private readonly debounceMs: number;
  private readonly maxQueued: number;
  private readonly maxTracked: number;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private nextFlush: FlushRequest | null = null;
  private seq = 0;

  constructor(options?: EventQueueOptions) {
    this.storage = createSafeStorage(options?.storage);
    this.batchSize = options?.batchSize ?? EventQueue.DEFAULT_BATCH_SIZE;
    this.debounceMs = options?.debounceMs ?? EventQueue.DEFAULT_DEBOUNCE_MS;
    this.maxQueued = options?.maxQueued ?? EventQueue.DEFAULT_MAX_QUEUED;
    this.maxTracked = options?.maxTracked ?? EventQueue.DEFAULT_MAX_TRACKED;
  }

  private readQueue(): QueuedRecord[] {
    return readJsonArray<unknown>(this.storage, EventQueue.QUEUE_KEY).filter(isValidQueuedRecord);
  }

  private writeQueue(records: QueuedRecord[]): void {
    const trimmed =
      records.length > this.maxQueued ? records.slice(records.length - this.maxQueued) : records;
    writeJsonArray(this.storage, EventQueue.QUEUE_KEY, trimmed);
  }

  private readTracked(): string[] {
    return readJsonArray<unknown>(this.storage, EventQueue.TRACKED_KEY).filter(
      (item): item is string => typeof item === 'string'
    );
  }

  private writeTracked(keys: string[]): void {
    const trimmed =
      keys.length > this.maxTracked ? keys.slice(keys.length - this.maxTracked) : keys;
    writeJsonArray(this.storage, EventQueue.TRACKED_KEY, trimmed);
  }

  get size(): number {
    return this.readQueue().length;
  }

  /**
   * Enqueues an event if `(trackingId, type)` has not already been queued.
   * Returns true if enqueued, false if deduplicated.
   */
  enqueue(
    event: PopupEvent,
    owner: { workspaceId: string; playerId: string }
  ): boolean {
    const dedupeKey = `${event.trackingId}:${event.type}`;
    const tracked = this.readTracked();
    if (tracked.includes(dedupeKey)) {
      return false;
    }

    const queue = this.readQueue();
    this.seq += 1;
    queue.push({
      id: `${Date.now()}-${this.seq}-${Math.random().toString(36).slice(2, 8)}`,
      workspaceId: owner.workspaceId,
      playerId: owner.playerId,
      event
    });
    tracked.push(dedupeKey);

    this.writeQueue(queue);
    this.writeTracked(tracked);
    logDebug(`queued ${event.type} ${event.trackingId}`);
    return true;
  }

  scheduleFlush(
    client: PopupClient,
    context: RequestContext,
    onAuthFailure?: () => void
  ): void {
    this.cancelScheduledFlush();
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.flush(client, context).catch((error: unknown) => {
        if (error instanceof PopupHttpError && error.isAuthFailure) {
          onAuthFailure?.();
        }
      });
    }, this.debounceMs);
  }

  cancelScheduledFlush(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /** Read through a method so TS does not narrow away concurrent nextFlush writes. */
  private readNextFlush(): FlushRequest | null {
    return this.nextFlush;
  }

  /**
   * Flushes all queued events belonging to `context`'s player in batches of up to `batchSize`.
   * Leaves other players' events untouched. Retries later on network/non-auth failures.
   * Rethrows auth failures (401/403) so the SDK can pause until a new token is supplied.
   */
  flush(
    client: PopupClient,
    context: RequestContext,
    options?: SendEventsOptions
  ): Promise<void> {
    this.cancelScheduledFlush();
    if (this.flushing) {
      this.nextFlush = { client, context, options };
      return this.flushing;
    }

    const run = (async () => {
      try {
        let current: FlushRequest = { client, context, options };
        while (true) {
          this.nextFlush = null;
          try {
            await this.flushOnce(current.client, current.context, current.options);
          } catch (error) {
            if (error instanceof PopupHttpError && error.isAuthFailure) {
              // Concurrent flush() may have set nextFlush during the await above.
              const pending = this.readNextFlush();
              // Swallow only when a pending flush replaces auth (e.g. setPlayerToken).
              // Same-token overlap must propagate 401/403 so the SDK can pause.
              if (
                !pending ||
                (pending.context.playerToken === current.context.playerToken &&
                  pending.context.apiKey === current.context.apiKey)
              ) {
                throw error;
              }
            }
          }
          const queued = this.readNextFlush();
          if (!queued) break;
          current = queued;
          this.nextFlush = null;
        }
      } finally {
        this.flushing = null;
      }
    })();

    this.flushing = run;
    return run;
  }

  private async flushOnce(
    client: PopupClient,
    context: RequestContext,
    options?: SendEventsOptions
  ): Promise<void> {
    const matching = this.readQueue().filter(
      (item) =>
        item.workspaceId === context.workspaceId && item.playerId === context.playerId
    );

    for (let start = 0; start < matching.length; start += this.batchSize) {
      const batch = matching.slice(start, start + this.batchSize);
      try {
        await client.sendEvents(
          context,
          batch.map((item) => item.event),
          options
        );
      } catch (error) {
        if (error instanceof PopupHttpError && error.isAuthFailure) {
          logDebug(`event send refused (${error.status}), pausing`);
          throw error;
        }
        logDebug('event send failed, will retry later', error);
        return;
      }

      const sentIds = new Set(batch.map((item) => item.id));
      const remaining = this.readQueue().filter((item) => !sentIds.has(item.id));
      this.writeQueue(remaining);
    }
  }
}
