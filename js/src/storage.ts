import { PopupClient, PopupHttpError, type SendEventsOptions } from './client';
import { logDebug } from './log';
import type { PopupEvent, RequestContext } from './types';

export interface StorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  /** Optional prefix listing for merge-safe auxiliary records (e.g. release intents). */
  listKeys?(prefix: string): string[];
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

  listKeys(prefix: string): string[] {
    const keys: string[] = [];
    for (const key of this.map.keys()) {
      if (key.startsWith(prefix)) keys.push(key);
    }
    return keys;
  }
}

function isStorageQuotaExceeded(error: unknown): boolean {
  if (!(error instanceof DOMException)) return false;
  return (
    error.name === 'QuotaExceededError' ||
    error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    error.code === 22
  );
}

/** True when the queue/shown adapter is the origin `localStorage` (survives navigation). */
export function queueStorageIsDurable(adapter: StorageAdapter): boolean {
  try {
    if (typeof globalThis.localStorage === 'undefined') return false;
    return adapter === (globalThis.localStorage as unknown as StorageAdapter);
  } catch {
    return false;
  }
}

export function createSafeStorage(preferred?: StorageAdapter): StorageAdapter {
  if (preferred) return preferred;
  try {
    const ls = globalThis.localStorage;
    if (typeof ls === 'undefined') {
      return new MemoryStorage();
    }
    // Prove reads work even when the origin is out of quota.
    ls.getItem('optikpi_inapp.__probe_read__');
    const testKey = 'optikpi_inapp.__test__';
    try {
      ls.setItem(testKey, '1');
      ls.removeItem(testKey);
    } catch (error) {
      if (isStorageQuotaExceeded(error)) {
        return ls;
      }
      throw error;
    }
    return ls;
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

function writeJsonArray(storage: StorageAdapter, key: string, items: unknown[]): boolean {
  try {
    storage.setItem(key, JSON.stringify(items));
    return true;
  } catch {
    // Quota or SecurityError: caller decides whether the mutation can continue.
    return false;
  }
}

function readJsonObject<T>(storage: StorageAdapter, key: string): T | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJsonObject(storage: StorageAdapter, key: string, value: unknown): boolean {
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

const MUTATION_LOCK_KEY = 'optikpi_inapp.lock';
const MUTATION_LOCK_TTL_MS = 2000;
const MUTATION_LOCK_ATTEMPTS = 40;
const MUTATION_LOCK_RETRY_DELAY_MS = 50;

export class StorageLockBusy extends Error {
  constructor() {
    super('storage mutex busy');
    this.name = 'StorageLockBusy';
  }
}

let tabMutationDepth = 0;
let tabMutationToken: string | null = null;

function mutationLockIsExpired(value: string | null): boolean {
  if (!value) return true;
  const lockedAt = Number(String(value).split('-', 1)[0]);
  return !Number.isFinite(lockedAt) || Date.now() - lockedAt >= MUTATION_LOCK_TTL_MS;
}

/** Acquire only when the lock is missing/expired and still matches the observed snapshot (CAS). */
function tryAcquireMutationLock(storage: StorageAdapter, token: string): boolean {
  for (let attempt = 0; attempt < 16; attempt++) {
    const observed = storage.getItem(MUTATION_LOCK_KEY);
    if (observed !== null && !mutationLockIsExpired(observed)) {
      return false;
    }
    if (storage.getItem(MUTATION_LOCK_KEY) !== observed) {
      continue;
    }
    storage.setItem(MUTATION_LOCK_KEY, token);
    if (storage.getItem(MUTATION_LOCK_KEY) !== token) {
      continue;
    }
    if (storage.getItem(MUTATION_LOCK_KEY) !== token) {
      continue;
    }
    return true;
  }
  return false;
}

/** True while this tab holds the storage mutex and still owns the persisted lock token. */
function holdsMutationLock(storage: StorageAdapter): boolean {
  return (
    tabMutationDepth > 0 &&
    tabMutationToken !== null &&
    storage.getItem(MUTATION_LOCK_KEY) === tabMutationToken
  );
}

function assertHoldsMutationLock(storage: StorageAdapter): void {
  if (tabMutationDepth === 0) {
    return;
  }
  if (!holdsMutationLock(storage)) {
    throw new StorageLockBusy();
  }
}

function releaseMutationLock(storage: StorageAdapter, token: string): void {
  if (storage.getItem(MUTATION_LOCK_KEY) === token) {
    storage.removeItem(MUTATION_LOCK_KEY);
  }
}

/**
 * Best-effort exclusive section for localStorage read-modify-write across tabs.
 * Prefer Web Locks when available (async path); sync callers use a short mutex.
 * Lock I/O failures (quota / SecurityError) fall through to an unlocked mutation so
 * tracking never aborts CTA handlers that call enqueue/markShown.
 * When the mutex stays busy for the whole spin, `onBusy` runs instead of `fn` so a
 * caller can refuse the mutation rather than racing the lock holder.
 */
function withSyncStorageLock<T>(storage: StorageAdapter, fn: () => T, onBusy?: () => T): T {
  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let sawBusy = false;
  for (let attempt = 0; attempt < MUTATION_LOCK_ATTEMPTS; attempt++) {
    try {
      if (!tryAcquireMutationLock(storage, token)) {
        sawBusy = true;
        continue;
      }
      if (storage.getItem(MUTATION_LOCK_KEY) !== token) {
        sawBusy = true;
        try {
          releaseMutationLock(storage, token);
        } catch {
          // Best-effort.
        }
        continue;
      }
      tabMutationDepth += 1;
      tabMutationToken = token;
      try {
        if (storage.getItem(MUTATION_LOCK_KEY) !== token) {
          throw new StorageLockBusy();
        }
        return fn();
      } catch (error) {
        if (error instanceof StorageLockBusy) {
          sawBusy = true;
          continue;
        }
        throw error;
      } finally {
        tabMutationDepth -= 1;
        if (tabMutationDepth === 0) {
          tabMutationToken = null;
        }
        try {
          releaseMutationLock(storage, token);
        } catch {
          // Unlock best-effort; persistence helpers already tolerate write failures.
        }
      }
    } catch (error) {
      if (error instanceof StorageLockBusy) {
        sawBusy = true;
        continue;
      }
      // Mutex unavailable — continue without exclusive locking.
      return fn();
    }
  }
  if (sawBusy) {
    if (onBusy) return onBusy();
    throw new StorageLockBusy();
  }
  return fn();
}

async function withAsyncStorageLock<T>(storage: StorageAdapter, fn: () => T | Promise<T>): Promise<T> {
  const runWithSyncMutex = (): T => {
    const result = fn();
    if (result instanceof Promise) {
      throw new Error('withAsyncStorageLock callback must be synchronous');
    }
    return result as T;
  };

  const executeWithRetry = async (): Promise<T> => {
    for (let attempt = 0; attempt < MUTATION_LOCK_ATTEMPTS; attempt++) {
      try {
        return withSyncStorageLock(storage, runWithSyncMutex);
      } catch (error) {
        if (!(error instanceof StorageLockBusy)) throw error;
        if (attempt === MUTATION_LOCK_ATTEMPTS - 1) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, MUTATION_LOCK_RETRY_DELAY_MS));
      }
    }
    throw new StorageLockBusy();
  };

  const locks = globalThis.navigator?.locks;
  if (locks && typeof locks.request === 'function') {
    return locks.request('optikpi_inapp.storage', executeWithRetry);
  }
  return executeWithRetry();
}

function subscribeStorageKey(
  key: string,
  onChange: () => void
): () => void {
  if (typeof globalThis.addEventListener !== 'function') {
    return () => undefined;
  }
  const handler = (event: Event) => {
    const storageEvent = event as StorageEvent;
    if (storageEvent.key === key || storageEvent.key === null) {
      onChange();
    }
  };
  globalThis.addEventListener('storage', handler);
  return () => globalThis.removeEventListener('storage', handler);
}

type ClaimOutcome = 'won' | 'lost' | 'contended' | 'unavailable';

/** `contended` means the id is still unclaimed and the caller should retry. */
export type ShownClaimResult = 'won' | 'lost' | 'contended';

const SHOWN_NEVER_EXP_MS = 0;
type ShownSerializedEntry = string | { id: string; exp: number };

function parseShownEntry(item: unknown): { id: string; exp: number } | null {
  if (typeof item === 'string' && item.length > 0) {
    return { id: item, exp: SHOWN_NEVER_EXP_MS };
  }
  if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    const id = record.id;
    if (typeof id === 'string' && id.length > 0) {
      const exp =
        typeof record.exp === 'number' && Number.isFinite(record.exp)
          ? record.exp
          : SHOWN_NEVER_EXP_MS;
      return { id, exp };
    }
  }
  return null;
}

function serializeShownEntries(entries: Map<string, number>): ShownSerializedEntry[] {
  const out: ShownSerializedEntry[] = [];
  for (const [id, exp] of entries) {
    if (exp === SHOWN_NEVER_EXP_MS) out.push(id);
    else out.push({ id, exp });
  }
  return out;
}

export type ShownStoreDeps = {
  now?: () => number;
};

export class ShownStore {
  static readonly STORAGE_KEY = 'optikpi_inapp.shown';
  /** Popup ids queued for removal when a synchronous release could not persist (e.g. mutex busy on unload). */
  static readonly RELEASE_INTENTS_KEY = 'optikpi_inapp.shown.release_intents';
  /** Per-entry earned BFCache impression payloads (`<key>.<stageId>`). */
  static readonly BFCACHE_EARNED_IMPRESSION_KEY = 'optikpi_inapp.bfcache_earned_impression';
  /** Manifest of staged BFCache earned-impression stage ids. */
  static readonly BFCACHE_EARNED_IMPRESSIONS_MANIFEST_KEY =
    'optikpi_inapp.bfcache_earned_impressions';
  /** How long past popup expiry an id is kept (device clock may run ahead). */
  static readonly EXPIRY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

  private readonly storage: StorageAdapter;
  private readonly now: () => number;
  private cache: Set<string> | null = null;
  /** Claims kept when localStorage cannot persist them. Valid for this tab only. */
  private readonly sessionClaims = new Set<string>();
  private readonly pendingReleaseIds = new Set<string>();
  /** Release retries waiting on a durable intent that never persisted (e.g. quota). */
  private readonly pendingReleaseIntentUnpublished = new Set<string>();
  private releaseRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubscribeStorage: () => void;

  constructor(storage?: StorageAdapter, deps?: ShownStoreDeps) {
    this.storage = createSafeStorage(storage);
    this.now = deps?.now ?? (() => Date.now());
    const invalidateCache = () => {
      this.cache = null;
    };
    const stopShown = subscribeStorageKey(ShownStore.STORAGE_KEY, invalidateCache);
    const stopIntents = subscribeStorageKey(ShownStore.RELEASE_INTENTS_KEY, invalidateCache);
    this.unsubscribeStorage = () => {
      stopShown();
      stopIntents();
    };
  }

  private readEntries(): Map<string, number> {
    const raw = readJsonArray<unknown>(this.storage, ShownStore.STORAGE_KEY);
    const entries = new Map<string, number>();
    for (const item of raw) {
      const parsed = parseShownEntry(item);
      if (parsed) entries.set(parsed.id, parsed.exp);
    }
    return entries;
  }

  private writeEntries(entries: Map<string, number>): boolean {
    return writeJsonArray(this.storage, ShownStore.STORAGE_KEY, serializeShownEntries(entries));
  }

  private expiryMillis(expiresAt?: Date | null): number {
    if (!expiresAt) return SHOWN_NEVER_EXP_MS;
    return Math.max(1, expiresAt.getTime());
  }

  /** Returns true when any expired record was removed. */
  private pruneEntries(entries: Map<string, number>): boolean {
    const nowMs = this.now();
    const grace = ShownStore.EXPIRY_GRACE_MS;
    let pruned = false;
    for (const [id, exp] of entries) {
      if (exp !== SHOWN_NEVER_EXP_MS && exp + grace <= nowMs) {
        entries.delete(id);
        pruned = true;
      }
    }
    return pruned;
  }

  private entryIds(entries: Map<string, number>): string[] {
    return [...entries.keys()];
  }

  /** Read + in-memory expiry only (no storage write). */
  private readEntriesForSelection(): Map<string, number> {
    const entries = this.readEntries();
    this.pruneEntries(entries);
    this.consumeReleaseIntents(entries, false);
    return entries;
  }

  /** Prunes expired ids and persists when anything was removed. Caller must hold the storage lock. */
  private readPruneMaybePersist(): Map<string, number> {
    const entries = this.readEntries();
    const pruned = this.pruneEntries(entries);
    const { changed: released, consumedIds } = this.applyReleaseIntents(entries);
    if (pruned || released) {
      if (!this.writeEntries(entries)) {
        const fresh = this.readEntries();
        this.pruneEntries(fresh);
        return fresh;
      }
      if (consumedIds.length > 0) {
        this.clearConsumedReleaseIntents(consumedIds);
      }
    }
    return entries;
  }

  private releaseIntentRecordKey(id: string): string {
    return `${ShownStore.RELEASE_INTENTS_KEY}.${id}`;
  }

  private readReleaseIntentManifestIds(): string[] {
    return readJsonArray<unknown>(this.storage, ShownStore.RELEASE_INTENTS_KEY).filter(
      (id): id is string => typeof id === 'string' && id.length > 0
    );
  }

  private listReleaseIntentRecordIds(): string[] {
    const prefix = `${ShownStore.RELEASE_INTENTS_KEY}.`;
    if (typeof this.storage.listKeys === 'function') {
      return this.storage.listKeys(prefix).map((key) => key.slice(prefix.length));
    }
    try {
      if (typeof globalThis.localStorage !== 'undefined') {
        const ls = globalThis.localStorage as unknown as StorageAdapter;
        if (this.storage === ls) {
          const ids: string[] = [];
          for (let index = 0; index < globalThis.localStorage.length; index += 1) {
            const key = globalThis.localStorage.key(index);
            if (key?.startsWith(prefix)) {
              ids.push(key.slice(prefix.length));
            }
          }
          return ids;
        }
      }
    } catch {
      // Enumeration unavailable; rely on manifest only.
    }
    return [];
  }

  private releaseIntentRecordIsPresent(id: string): boolean {
    try {
      return this.storage.getItem(this.releaseIntentRecordKey(id)) !== null;
    } catch {
      return false;
    }
  }

  private readReleaseIntentIds(): string[] {
    const merged = new Set<string>();
    for (const id of this.listReleaseIntentRecordIds()) {
      merged.add(id);
    }
    for (const id of this.readReleaseIntentManifestIds()) {
      if (this.releaseIntentRecordIsPresent(id)) {
        merged.add(id);
      }
    }
    return [...merged];
  }

  private writeReleaseIntentIds(ids: string[]): void {
    if (ids.length === 0) {
      try {
        this.storage.removeItem(ShownStore.RELEASE_INTENTS_KEY);
      } catch {
        // Best-effort cleanup.
      }
      return;
    }
    writeJsonArray(this.storage, ShownStore.RELEASE_INTENTS_KEY, ids);
  }

  /** Applies durable release intents in memory; returns ids removed from `entries`. */
  private applyReleaseIntents(entries: Map<string, number>): {
    changed: boolean;
    consumedIds: string[];
  } {
    const intents = this.readReleaseIntentIds();
    const consumedIds: string[] = [];
    for (const id of intents) {
      entries.delete(id);
      consumedIds.push(id);
    }
    return { changed: consumedIds.length > 0, consumedIds };
  }

  /** Applies durable release intents; optionally clears them from storage after consumption. */
  private consumeReleaseIntents(entries: Map<string, number>, persistIntentCleanup: boolean): boolean {
    const { changed, consumedIds } = this.applyReleaseIntents(entries);
    if (persistIntentCleanup && consumedIds.length > 0) {
      this.clearConsumedReleaseIntents(consumedIds);
    }
    return changed;
  }

  private clearConsumedReleaseIntents(consumedIds: string[]): void {
    if (consumedIds.length === 0) return;
    const consumed = new Set(consumedIds);
    const remainingManifest = this.readReleaseIntentManifestIds().filter((id) => !consumed.has(id));
    this.writeReleaseIntentIds(remainingManifest);
    for (const id of consumedIds) {
      try {
        this.storage.removeItem(this.releaseIntentRecordKey(id));
      } catch {
        // Best-effort.
      }
    }
  }

  /** Records a release intent without the storage mutex (survives tab teardown). */
  private recordReleaseIntentBestEffort(id: string): boolean {
    try {
      this.storage.setItem(this.releaseIntentRecordKey(id), '1');
      this.mergeReleaseIntentManifest(id);
      this.pendingReleaseIntentUnpublished.delete(id);
      return true;
    } catch {
      // Intent is advisory; in-memory retry remains as a fast path.
      return false;
    }
  }

  private queueDeferredRelease(id: string): void {
    if (!this.recordReleaseIntentBestEffort(id)) {
      this.pendingReleaseIntentUnpublished.add(id);
    }
    this.pendingReleaseIds.add(id);
    this.scheduleReleaseRetry();
    this.cache = null;
  }

  private mergeReleaseIntentManifest(id: string): void {
    if (!this.releaseIntentRecordIsPresent(id)) {
      return;
    }
    for (let attempt = 0; attempt < 16; attempt += 1) {
      if (!this.releaseIntentRecordIsPresent(id)) {
        return;
      }
      const intents = new Set(this.readReleaseIntentManifestIds());
      if (intents.has(id)) return;
      intents.add(id);
      this.writeReleaseIntentIds([...intents]);
      if (this.readReleaseIntentManifestIds().includes(id)) return;
    }
  }

  private clearReleaseIntent(id: string): void {
    try {
      this.storage.removeItem(this.releaseIntentRecordKey(id));
      const intents = this.readReleaseIntentManifestIds().filter((item) => item !== id);
      this.writeReleaseIntentIds(intents);
    } catch {
      // Best-effort.
    }
  }

  /** Always merge the latest shared IDs before selection/persistence. */
  private loadFresh(): Set<string> {
    const entries = withSyncStorageLock(
      this.storage,
      () => this.readPruneMaybePersist(),
      () => this.readEntriesForSelection()
    );
    this.cache = new Set(this.entryIds(entries));
    return this.cache;
  }

  has(id: string): boolean {
    if (this.sessionClaims.has(id)) return true;
    // Reload so another tab's markShown() is visible before we select a popup.
    return this.loadFresh().has(id);
  }

  /**
   * Atomically records `id` if it is not already shown.
   * `won` is the caller that may render it. `lost` means the id is already shown.
   * `contended` means the shared mutex or claim token was busy and the id was not stored,
   * so the caller should keep the popup and try again.
   * A failed claimant never leaves `id` stored without a winner.
   * If persistence is unavailable, the claim is kept for this session only.
   */
  claimShown(id: string, expiresAt?: Date | null): ShownClaimResult {
    if (this.sessionClaims.has(id)) return 'lost';
    let outcome: ClaimOutcome;
    try {
      outcome = withSyncStorageLock(
        this.storage,
        () => this.persistClaim(id, expiresAt),
        () => 'contended'
      );
    } catch {
      outcome = 'unavailable';
    }
    if (outcome === 'won') return 'won';
    if (outcome === 'unavailable') {
      this.cancelPendingRelease(id);
      this.rememberSessionClaim(id);
      return 'won';
    }
    if (outcome === 'contended') return 'contended';
    return 'lost';
  }

  /**
   * Commits `id` only while this caller still holds the claim token.
   * Losing the token rolls the write back so a failed claimant cannot consume the popup.
   */
  private persistClaim(id: string, expiresAt?: Date | null): ClaimOutcome {
    const token = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const claimKey = `${ShownStore.STORAGE_KEY}.claim`;
    const exp = this.expiryMillis(expiresAt);
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        const entries = this.readPruneMaybePersist();
        if (entries.has(id)) {
          this.cancelPendingRelease(id);
          this.cache = new Set(this.entryIds(entries));
          return 'lost';
        }
        if (!this.tryAcquireClaim(claimKey, token)) continue;
        try {
          const latest = this.readPruneMaybePersist();
          if (latest.has(id)) {
            this.cancelPendingRelease(id);
            this.cache = new Set(this.entryIds(latest));
            return 'lost';
          }
          latest.set(id, exp);
          const serialized = serializeShownEntries(latest);
          const previous = this.storage.getItem(ShownStore.STORAGE_KEY);
          if (!writeJsonArray(this.storage, ShownStore.STORAGE_KEY, serialized)) {
            return 'unavailable';
          }
          if (this.storage.getItem(claimKey) !== token) {
            const undo = this.undoUncommittedShownWrite(id, previous, serialized);
            if (undo === 'retry') continue;
            return undo;
          }
          const verify = this.readEntries();
          this.cache = new Set(this.entryIds(verify));
          if (verify.has(id)) {
            this.cancelPendingRelease(id);
            return 'won';
          }
        } finally {
          this.releaseClaim(claimKey, token);
        }
      }
      // The id was never stored. Another tab still holds the claim, so this is not a loss.
      return 'contended';
    } catch {
      return 'unavailable';
    }
  }

  private tryAcquireClaim(claimKey: string, token: string): boolean {
    const existing = this.storage.getItem(claimKey);
    if (this.claimHeldByOther(existing, token)) return false;
    this.storage.setItem(claimKey, token);
    return this.storage.getItem(claimKey) === token;
  }

  private claimHeldByOther(existing: string | null, token: string): boolean {
    if (!existing || existing === token) return false;
    const lockedAt = Number(String(existing).split('-', 1)[0]);
    return Number.isFinite(lockedAt) && Date.now() - lockedAt < MUTATION_LOCK_TTL_MS;
  }

  private releaseClaim(claimKey: string, token: string): void {
    try {
      if (this.storage.getItem(claimKey) === token) {
        this.storage.removeItem(claimKey);
      }
    } catch {
      // Unlock best-effort; a leftover claim expires with the mutex TTL.
    }
  }

  /**
   * Drops our shown-id write when we no longer own the claim.
   * Leaves another tab's commit in place when the stored document is no longer ours.
   */
  private undoUncommittedShownWrite(
    id: string,
    previous: string | null,
    serialized: ShownSerializedEntry[]
  ): 'retry' | 'lost' | 'unavailable' {
    const expected = JSON.stringify(serialized);
    const current = this.storage.getItem(ShownStore.STORAGE_KEY);
    if (current === expected) {
      if (previous === null) this.storage.removeItem(ShownStore.STORAGE_KEY);
      else this.storage.setItem(ShownStore.STORAGE_KEY, previous);
      const after = this.storage.getItem(ShownStore.STORAGE_KEY);
      const restored = previous === null ? after === null : after === previous;
      if (restored) return 'retry';
    }
    const entries = this.readEntries();
    this.cache = new Set(this.entryIds(entries));
    if (entries.has(id)) return 'lost';
    return current === expected ? 'unavailable' : 'retry';
  }

  /** Session-local win used when storage cannot record the claim. */
  private rememberSessionClaim(id: string): void {
    this.sessionClaims.add(id);
    const ids = this.cache ?? new Set(this.entryIds(this.readEntries()));
    ids.add(id);
    this.cache = ids;
    logDebug(`shown claim for ${id} kept in session memory`);
  }

  /** Drops a claim when the popup will not actually be retained. */
  releaseShown(id: string): void {
    this.sessionClaims.delete(id);
    if (this.cache) {
      this.cache.delete(id);
    }
    this.persistReleaseShown(id);
  }

  private persistReleaseShown(id: string): void {
    try {
      withSyncStorageLock(
        this.storage,
        () => {
          const entries = this.readPruneMaybePersist();
          if (this.pendingReleaseIds.has(id)) {
            const releaseAction = this.evaluateDeferredRelease(id, entries);
            if (releaseAction === 'abort') {
              this.pendingReleaseIds.delete(id);
              this.pendingReleaseIntentUnpublished.delete(id);
              this.cache = new Set(this.entryIds(entries));
              return;
            }
            if (releaseAction === 'done') {
              this.pendingReleaseIds.delete(id);
              this.pendingReleaseIntentUnpublished.delete(id);
              this.clearReleaseIntent(id);
              this.cache = new Set(this.entryIds(entries));
              return;
            }
          }
          entries.delete(id);
          this.cache = new Set(this.entryIds(entries));
          if (!this.writeEntries(entries)) {
            this.queueDeferredRelease(id);
            return;
          }
          this.pendingReleaseIds.delete(id);
          this.pendingReleaseIntentUnpublished.delete(id);
          this.clearReleaseIntent(id);
        },
        () => {
          this.queueDeferredRelease(id);
        }
      );
    } catch {
      this.queueDeferredRelease(id);
    }
  }

  private cancelPendingRelease(id: string): void {
    if (!this.pendingReleaseIds.has(id)) {
      return;
    }
    this.pendingReleaseIds.delete(id);
    this.pendingReleaseIntentUnpublished.delete(id);
    this.clearReleaseIntent(id);
  }

  private hasDurableReleaseIntent(id: string): boolean {
    if (this.readReleaseIntentManifestIds().includes(id)) return true;
    try {
      return this.storage.getItem(this.releaseIntentRecordKey(id)) !== null;
    } catch {
      return false;
    }
  }

  /**
   * Deferred releases may only remove storage when a durable rollback intent still exists.
   * If another tab consumed the intent and claimed the popup, abandon the stale retry.
   */
  private evaluateDeferredRelease(
    id: string,
    entries: Map<string, number>
  ): 'proceed' | 'abort' | 'done' {
    if (!entries.has(id)) return 'done';
    if (this.hasDurableReleaseIntent(id)) return 'proceed';
    if (this.pendingReleaseIntentUnpublished.has(id)) return 'proceed';
    return 'abort';
  }

  private bfcacheEarnedStageId(workspaceId: string, playerId: string, popupId: string): string {
    return encodeURIComponent(`${workspaceId}|${playerId}|${popupId}`);
  }

  private decodeBfcacheEarnedStageId(
    stageId: string
  ): { workspaceId: string; playerId: string; popupId: string } | null {
    const decoded = decodeURIComponent(stageId);
    const parts = decoded.split('|');
    if (parts.length !== 3) return null;
    return { workspaceId: parts[0]!, playerId: parts[1]!, popupId: parts[2]! };
  }

  private bfcacheEarnedRecordKey(stageId: string): string {
    return `${ShownStore.BFCACHE_EARNED_IMPRESSION_KEY}.${stageId}`;
  }

  private readBfcacheEarnedManifestIds(): string[] {
    return readJsonArray<unknown>(this.storage, ShownStore.BFCACHE_EARNED_IMPRESSIONS_MANIFEST_KEY).filter(
      (id): id is string => typeof id === 'string' && id.length > 0
    );
  }

  private writeBfcacheEarnedManifestIds(ids: string[]): void {
    if (ids.length === 0) {
      try {
        this.storage.removeItem(ShownStore.BFCACHE_EARNED_IMPRESSIONS_MANIFEST_KEY);
      } catch {
        // Best-effort.
      }
      return;
    }
    writeJsonArray(this.storage, ShownStore.BFCACHE_EARNED_IMPRESSIONS_MANIFEST_KEY, ids);
  }

  private mergeBfcacheEarnedManifest(stageId: string): void {
    const ids = new Set(this.readBfcacheEarnedManifestIds());
    if (ids.has(stageId)) return;
    ids.add(stageId);
    this.writeBfcacheEarnedManifestIds([...ids]);
  }

  stageBfcacheEarnedImpression(payload: {
    workspaceId: string;
    playerId: string;
    apiKey: string;
    baseUrl: string;
    playerToken: string;
    earnedImpressionAt: string;
    popup: {
      id: string;
      trackingId: string;
      createdAt: string;
      expiresAt?: string | null;
      content: unknown;
    };
  }): void {
    try {
      const stageId = this.bfcacheEarnedStageId(
        payload.workspaceId,
        payload.playerId,
        payload.popup.id
      );
      if (!writeJsonObject(this.storage, this.bfcacheEarnedRecordKey(stageId), payload)) return;
      this.mergeBfcacheEarnedManifest(stageId);
    } catch {
      // Best-effort; in-memory finalize may still complete in this document.
    }
  }

  readStagedBfcacheEarnedImpression(
    workspaceId: string,
    playerId: string
  ): {
    workspaceId: string;
    playerId: string;
    apiKey: string;
    baseUrl: string;
    playerToken: string;
    earnedImpressionAt: string;
    popup: {
      id: string;
      trackingId: string;
      createdAt: string;
      expiresAt?: string | null;
      content: unknown;
    };
  } | null {
    for (const stageId of this.readBfcacheEarnedManifestIds()) {
      const decoded = this.decodeBfcacheEarnedStageId(stageId);
      if (!decoded) continue;
      if (decoded.workspaceId !== workspaceId || decoded.playerId !== playerId) continue;
      const raw = readJsonObject<unknown>(this.storage, this.bfcacheEarnedRecordKey(stageId));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const record = raw as Record<string, unknown>;
      if (record.workspaceId !== workspaceId || record.playerId !== playerId) continue;
      if (
        typeof record.apiKey !== 'string' ||
        typeof record.baseUrl !== 'string' ||
        typeof record.playerToken !== 'string' ||
        typeof record.earnedImpressionAt !== 'string'
      ) {
        continue;
      }
      const popup = record.popup;
      if (typeof popup !== 'object' || popup === null || Array.isArray(popup)) continue;
      const p = popup as Record<string, unknown>;
      if (
        typeof p.id !== 'string' ||
        typeof p.trackingId !== 'string' ||
        typeof p.createdAt !== 'string'
      ) {
        continue;
      }
      return {
        workspaceId,
        playerId,
        apiKey: record.apiKey,
        baseUrl: record.baseUrl,
        playerToken: record.playerToken,
        earnedImpressionAt: record.earnedImpressionAt,
        popup: {
          id: p.id,
          trackingId: p.trackingId,
          createdAt: p.createdAt,
          expiresAt: typeof p.expiresAt === 'string' || p.expiresAt === null ? p.expiresAt : undefined,
          content: p.content ?? { version: 1, layout: 'modal', size: 'md', title: '' }
        }
      };
    }
    return null;
  }

  clearStagedBfcacheEarnedImpression(scope?: {
    workspaceId: string;
    playerId: string;
    popupId?: string;
  }): void {
    try {
      const manifest = this.readBfcacheEarnedManifestIds();
      const remaining: string[] = [];
      for (const stageId of manifest) {
        const decoded = this.decodeBfcacheEarnedStageId(stageId);
        if (!decoded) {
          remaining.push(stageId);
          continue;
        }
        const matchesScope =
          !scope ||
          (decoded.workspaceId === scope.workspaceId &&
            decoded.playerId === scope.playerId &&
            (!scope.popupId || scope.popupId === decoded.popupId));
        if (matchesScope) {
          this.storage.removeItem(this.bfcacheEarnedRecordKey(stageId));
        } else {
          remaining.push(stageId);
        }
      }
      this.writeBfcacheEarnedManifestIds(remaining);
    } catch {
      // Best-effort.
    }
  }

  private scheduleReleaseRetry(): void {
    if (this.releaseRetryTimer !== null) return;
    this.releaseRetryTimer = setTimeout(() => {
      this.releaseRetryTimer = null;
      const ids = [...this.pendingReleaseIds];
      for (const id of ids) {
        this.persistReleaseShown(id);
      }
    }, MUTATION_LOCK_RETRY_DELAY_MS);
  }

  markShown(id: string, expiresAt?: Date | null): void {
    this.claimShown(id, expiresAt);
  }

  clearCache(): void {
    this.cache = null;
  }

  /** Test helper: drop the storage listener. */
  dispose(): void {
    this.unsubscribeStorage();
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

export type EnqueueFlushHint = {
  client: PopupClient;
  owner: { workspaceId: string; playerId: string };
  resolveContext: () => RequestContext | null;
  onAuthFailure?: (sentContext: RequestContext) => void;
  isEligible?: () => boolean;
};

type FlushRequest = {
  client: PopupClient;
  context: RequestContext;
  options?: SendEventsOptions;
  isEligible?: () => boolean;
  /** Detached keepalive remainders cannot reject flush(); auth failures use this instead. */
  onAuthFailure?: (error: PopupHttpError) => void;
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
  private readonly queuePersistenceDurable: boolean;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingEnqueueRetries = new Map<
    string,
    {
      event: PopupEvent;
      owner: { workspaceId: string; playerId: string };
      flushHint?: EnqueueFlushHint;
    }
  >();
  private enqueueRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private nextFlush: FlushRequest | null = null;
  private inflightSendAbort: AbortController | null = null;
  private inflightContext: RequestContext | null = null;
  private readonly inflightIds = new Set<string>();
  /** Ids already handed to an unload keepalive POST; skip them in the in-flight pass. */
  private readonly handedOffIds = new Set<string>();
  /** Set when an unload flush arrives so later batches of the in-flight pass use keepalive. */
  private preferKeepalive = false;
  /** Events not yet persisted when unload arrives; sent on the next keepalive flush. */
  private keepaliveOrphanEvents: Array<{
    workspaceId: string;
    playerId: string;
    event: PopupEvent;
  }> = [];
  /** Orphans already sent but not yet acked; reclaimed on unload if navigation aborts the POST. */
  private inflightOrphanHandoff: Array<{
    workspaceId: string;
    playerId: string;
    event: PopupEvent;
  }> = [];
  /** Dedupes delivery debounce scheduling across persistence retries (not tied to retry map). */
  private readonly foregroundDeliveryScheduledKeys = new Set<string>();
  private seq = 0;

  constructor(options?: EventQueueOptions) {
    this.storage = createSafeStorage(options?.storage);
    this.queuePersistenceDurable = queueStorageIsDurable(this.storage);
    this.batchSize = options?.batchSize ?? EventQueue.DEFAULT_BATCH_SIZE;
    this.debounceMs = options?.debounceMs ?? EventQueue.DEFAULT_DEBOUNCE_MS;
    this.maxQueued = options?.maxQueued ?? EventQueue.DEFAULT_MAX_QUEUED;
    this.maxTracked = options?.maxTracked ?? EventQueue.DEFAULT_MAX_TRACKED;
  }

  private readQueue(): QueuedRecord[] {
    return readJsonArray<unknown>(this.storage, EventQueue.QUEUE_KEY).filter(isValidQueuedRecord);
  }

  private writeQueue(records: QueuedRecord[]): boolean {
    const trimmed =
      records.length > this.maxQueued ? records.slice(records.length - this.maxQueued) : records;
    return writeJsonArray(this.storage, EventQueue.QUEUE_KEY, trimmed);
  }

  /** Caller must hold the storage lock when used from overlapping flush paths. */
  private commitQueueWithoutSentIds(sentIds: Set<string>): void {
    for (let attempt = 0; attempt < 16; attempt++) {
      const remaining = this.readQueue().filter((item) => !sentIds.has(item.id));
      this.writeQueue(remaining);
      if (!this.readQueue().some((item) => sentIds.has(item.id))) {
        return;
      }
    }
  }

  private readTracked(): string[] {
    return readJsonArray<unknown>(this.storage, EventQueue.TRACKED_KEY).filter(
      (item): item is string => typeof item === 'string'
    );
  }

  private writeTracked(keys: string[]): boolean {
    const trimmed =
      keys.length > this.maxTracked ? keys.slice(keys.length - this.maxTracked) : keys;
    return writeJsonArray(this.storage, EventQueue.TRACKED_KEY, trimmed);
  }

  get size(): number {
    return this.readQueue().length;
  }

  /**
   * Enqueues an event if `(trackingId, type)` has not already been queued.
   * Returns true if enqueued, false if deduplicated.
   * Serialized across tabs so concurrent writers merge instead of overwriting.
   */
  enqueue(
    event: PopupEvent,
    owner: { workspaceId: string; playerId: string },
    flushHint?: EnqueueFlushHint,
    options?: { onMutexBusy?: 'retry' | 'keepaliveOrphan' }
  ): boolean {
    const dedupeKey = `${event.trackingId}:${event.type}`;
    this.seq += 1;
    const record: QueuedRecord = {
      id: `${Date.now()}-${this.seq}-${Math.random().toString(36).slice(2, 8)}`,
      workspaceId: owner.workspaceId,
      playerId: owner.playerId,
      event
    };

    let scheduleForegroundFlush: EnqueueFlushHint | undefined;
    try {
      const enqueued = withSyncStorageLock(
        this.storage,
        () => {
          // Retry-merge: if another tab overwrote between our write and verify, fold again.
          for (let attempt = 0; attempt < 16; attempt++) {
            assertHoldsMutationLock(this.storage);
            const tracked = this.readTracked();
            if (tracked.includes(dedupeKey)) {
              return false;
            }

            const queue = this.readQueue();
            if (queue.some((item) => item.id === record.id)) {
              return true;
            }

            assertHoldsMutationLock(this.storage);
            if (!this.writeQueue([...queue, record])) {
              logDebug(`enqueue could not persist ${event.type} ${event.trackingId}`);
              if (options?.onMutexBusy === 'keepaliveOrphan') {
                this.keepaliveOrphanEvents.push({
                  workspaceId: owner.workspaceId,
                  playerId: owner.playerId,
                  event
                });
                return false;
              }
              const retryKey = this.enqueueRetryKey(event, owner);
              const firstForegroundStage = !this.foregroundDeliveryScheduledKeys.has(retryKey);
              this.stageForegroundMemoryEvent(owner, event);
              this.scheduleEnqueueRetry(event, owner, flushHint);
              if (flushHint && firstForegroundStage) {
                this.foregroundDeliveryScheduledKeys.add(retryKey);
                scheduleForegroundFlush = flushHint;
              }
              return false;
            }

            assertHoldsMutationLock(this.storage);
            if (!this.readQueue().some((item) => item.id === record.id)) {
              continue;
            }

            this.clearForegroundMemoryEvent(owner, event);
            this.foregroundDeliveryScheduledKeys.delete(this.enqueueRetryKey(event, owner));
            assertHoldsMutationLock(this.storage);
            if (!this.writeTracked([...tracked, dedupeKey])) {
              continue;
            }
            assertHoldsMutationLock(this.storage);
            if (!this.readQueue().some((item) => item.id === record.id)) {
              continue;
            }
            if (!this.readTracked().includes(dedupeKey)) {
              continue;
            }
            logDebug(`queued ${event.type} ${event.trackingId}`);
            return true;
          }
          logDebug(`enqueue lost race for ${event.type} ${event.trackingId}`);
          return false;
        },
        () => {
          if (options?.onMutexBusy === 'keepaliveOrphan') {
            this.keepaliveOrphanEvents.push({
              workspaceId: owner.workspaceId,
              playerId: owner.playerId,
              event
            });
            return false;
          }
          this.scheduleEnqueueRetry(event, owner, flushHint);
          return false;
        }
      );
      if (scheduleForegroundFlush) {
        this.scheduleFlushAfterEnqueue(scheduleForegroundFlush);
      }
      return enqueued;
    } catch {
      // Persistence must not throw into popup click/dismiss handlers.
      return false;
    }
  }

  private takeKeepaliveOrphansFor(
    context: RequestContext,
    maxCount = Number.POSITIVE_INFINITY
  ): PopupEvent[] {
    const taken: PopupEvent[] = [];
    this.keepaliveOrphanEvents = this.keepaliveOrphanEvents.filter((item) => {
      if (taken.length >= maxCount) return true;
      if (item.workspaceId === context.workspaceId && item.playerId === context.playerId) {
        taken.push(item.event);
        return false;
      }
      return true;
    });
    return taken;
  }

  private stageOrphanHandoff(context: RequestContext, events: PopupEvent[]): void {
    const owner = { workspaceId: context.workspaceId, playerId: context.playerId };
    for (const event of events) {
      this.inflightOrphanHandoff.push({
        workspaceId: owner.workspaceId,
        playerId: owner.playerId,
        event
      });
    }
  }

  private clearOrphanHandoff(context: RequestContext, events: PopupEvent[]): void {
    const owner = { workspaceId: context.workspaceId, playerId: context.playerId };
    const keys = new Set(events.map((event) => this.enqueueRetryKey(event, owner)));
    this.inflightOrphanHandoff = this.inflightOrphanHandoff.filter(
      (item) =>
        !keys.has(
          this.enqueueRetryKey(item.event, {
            workspaceId: item.workspaceId,
            playerId: item.playerId
          })
        )
    );
  }

  private reclaimOrphanHandoffForUnload(): void {
    if (this.inflightOrphanHandoff.length === 0) return;
    for (const item of this.inflightOrphanHandoff) {
      this.keepaliveOrphanEvents.push(item);
    }
    this.inflightOrphanHandoff = [];
  }

  private restoreKeepaliveOrphans(context: RequestContext, events: PopupEvent[]): void {
    const owner = { workspaceId: context.workspaceId, playerId: context.playerId };
    for (const event of events) {
      if (this.enqueue(event, owner)) continue;
      this.keepaliveOrphanEvents.push({
        workspaceId: owner.workspaceId,
        playerId: owner.playerId,
        event
      });
    }
  }

  private enqueueRetryKey(
    event: PopupEvent,
    owner: { workspaceId: string; playerId: string }
  ): string {
    return JSON.stringify([
      owner.workspaceId,
      owner.playerId,
      event.trackingId,
      event.type,
      event.buttonIndex ?? null
    ]);
  }

  /** Events that could not be persisted but must still be deliverable in foreground flush. */
  private stageForegroundMemoryEvent(
    owner: { workspaceId: string; playerId: string },
    event: PopupEvent
  ): void {
    const key = this.enqueueRetryKey(event, owner);
    const already = this.keepaliveOrphanEvents.some(
      (item) =>
        item.workspaceId === owner.workspaceId &&
        item.playerId === owner.playerId &&
        this.enqueueRetryKey(item.event, owner) === key
    );
    if (already) return;
    this.keepaliveOrphanEvents.push({
      workspaceId: owner.workspaceId,
      playerId: owner.playerId,
      event
    });
  }

  private clearForegroundMemoryEvent(
    owner: { workspaceId: string; playerId: string },
    event: PopupEvent
  ): void {
    const key = this.enqueueRetryKey(event, owner);
    this.keepaliveOrphanEvents = this.keepaliveOrphanEvents.filter(
      (item) =>
        !(
          item.workspaceId === owner.workspaceId &&
          item.playerId === owner.playerId &&
          this.enqueueRetryKey(item.event, owner) === key
        )
    );
  }

  private acknowledgeOrphanDelivery(context: RequestContext, events: PopupEvent[]): void {
    if (events.length === 0) return;
    const owner = { workspaceId: context.workspaceId, playerId: context.playerId };
    for (const event of events) {
      const retryKey = this.enqueueRetryKey(event, owner);
      this.pendingEnqueueRetries.delete(retryKey);
      this.foregroundDeliveryScheduledKeys.delete(retryKey);
      this.clearForegroundMemoryEvent(owner, event);
    }
    this.removePersistedQueueCopies(owner, events);
    try {
      withSyncStorageLock(this.storage, () => {
        const tracked = this.readTracked();
        const additions = events
          .map((event) => `${event.trackingId}:${event.type}`)
          .filter((key) => !tracked.includes(key));
        if (additions.length === 0) return;
        this.writeTracked([...tracked, ...additions]);
      });
    } catch {
      logDebug('could not persist tracked keys after memory-backed delivery');
    }
  }

  /** Drops queue rows promoted while the same event was already in flight via memory orphans. */
  private removePersistedQueueCopies(
    owner: { workspaceId: string; playerId: string },
    events: PopupEvent[]
  ): void {
    if (events.length === 0) return;
    const dedupeKeys = new Set(events.map((event) => `${event.trackingId}:${event.type}`));
    try {
      withSyncStorageLock(this.storage, () => {
        const queue = this.readQueue();
        const removedIds: string[] = [];
        const next = queue.filter((item) => {
          if (item.workspaceId !== owner.workspaceId || item.playerId !== owner.playerId) {
            return true;
          }
          const key = `${item.event.trackingId}:${item.event.type}`;
          if (!dedupeKeys.has(key)) return true;
          removedIds.push(item.id);
          return false;
        });
        if (removedIds.length === 0) return;
        this.writeQueue(next);
        for (const id of removedIds) {
          this.inflightIds.delete(id);
          this.handedOffIds.delete(id);
        }
      });
    } catch {
      logDebug('could not remove persisted queue copies after memory-backed delivery');
    }
  }

  private scheduleEnqueueRetry(
    event: PopupEvent,
    owner: { workspaceId: string; playerId: string },
    flushHint?: EnqueueFlushHint
  ): void {
    const retryKey = this.enqueueRetryKey(event, owner);
    const existing = this.pendingEnqueueRetries.get(retryKey);
    if (!existing) {
      this.pendingEnqueueRetries.set(retryKey, { event, owner, flushHint });
    } else if (flushHint) {
      existing.flushHint = flushHint;
    }
    this.ensureEnqueueRetryTimer();
  }

  private flushPendingEnqueueRetries(): void {
    const pending = [...this.pendingEnqueueRetries.values()];
    this.pendingEnqueueRetries.clear();
    for (const item of pending) {
      const enqueued = this.enqueue(item.event, item.owner, item.flushHint);
      if (enqueued && item.flushHint) {
        this.scheduleFlushAfterEnqueue(item.flushHint);
      }
    }
  }

  private ensureEnqueueRetryTimer(): void {
    if (this.pendingEnqueueRetries.size === 0) return;
    if (this.enqueueRetryTimer !== null) return;
    this.enqueueRetryTimer = setTimeout(() => {
      this.enqueueRetryTimer = null;
      this.flushPendingEnqueueRetries();
    }, MUTATION_LOCK_RETRY_DELAY_MS);
  }

  /** Retries mutex-deferred enqueues immediately (e.g. when authentication resumes). */
  retryPendingEnqueues(): void {
    if (this.enqueueRetryTimer !== null) {
      clearTimeout(this.enqueueRetryTimer);
      this.enqueueRetryTimer = null;
    }
    this.flushPendingEnqueueRetries();
  }

  /** Whether a queued record may be included in an unload keepalive handoff. */
  private eligibleForKeepaliveHandoff(item: QueuedRecord, context: RequestContext): boolean {
    if (item.workspaceId !== context.workspaceId || item.playerId !== context.playerId) {
      return false;
    }
    if (!this.inflightIds.has(item.id)) return true;
    // In-memory queues lose in-flight batches if navigation aborts the ordinary POST.
    return !this.queuePersistenceDurable;
  }

  scheduleFlushAfterEnqueue(hint: EnqueueFlushHint): void {
    if (hint.isEligible && !hint.isEligible()) return;
    const context = hint.resolveContext();
    if (!context) return;
    this.scheduleFlush(hint.client, context, hint.onAuthFailure, hint.isEligible);
  }

  /**
   * Persists deferred enqueue retries before unload and stages any still-blocked events
   * for inclusion in the next keepalive flush.
   */
  prepareForUnloadFlush(): void {
    this.reclaimOrphanHandoffForUnload();
    if (this.enqueueRetryTimer !== null) {
      clearTimeout(this.enqueueRetryTimer);
      this.enqueueRetryTimer = null;
    }
    const pendingEntries = [...this.pendingEnqueueRetries.entries()];
    for (const [retryKey, item] of pendingEntries) {
      const enqueued = this.enqueue(item.event, item.owner, item.flushHint);
      if (enqueued) {
        this.pendingEnqueueRetries.delete(retryKey);
        if (item.flushHint) {
          this.scheduleFlushAfterEnqueue(item.flushHint);
        }
        continue;
      }
      // Keep the deferred entry for a later lifecycle retry; stage for keepalive when possible.
      this.stageForegroundMemoryEvent(item.owner, item.event);
    }
    this.ensureEnqueueRetryTimer();
  }

  scheduleFlush(
    client: PopupClient,
    context: RequestContext,
    onAuthFailure?: (sentContext: RequestContext) => void,
    isEligible?: () => boolean
  ): void {
    this.cancelScheduledFlush();
    const scheduledContext = context;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      // Honors authPaused / logout that happened after the debounce was scheduled.
      if (isEligible && !isEligible()) return;
      const notifyAuthFailure = onAuthFailure
        ? (_error: PopupHttpError) => {
            onAuthFailure(scheduledContext);
          }
        : undefined;
      void this.flush(client, scheduledContext, undefined, isEligible, notifyAuthFailure).catch(
        (error: unknown) => {
          if (error instanceof PopupHttpError && error.isAuthFailure) {
            onAuthFailure?.(scheduledContext);
          }
        }
      );
    }, this.debounceMs);
  }

  cancelScheduledFlush(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /** Cancels an in-flight ingest POST so a newer session flush can proceed. */
  abortInflightSend(): void {
    this.inflightSendAbort?.abort();
  }

  private ingestSessionDiffers(a: RequestContext, b: RequestContext): boolean {
    return (
      a.playerToken !== b.playerToken ||
      a.apiKey !== b.apiKey ||
      a.baseUrl !== b.baseUrl
    );
  }

  private flushContextDiffers(a: RequestContext, b: RequestContext): boolean {
    return this.ingestSessionDiffers(a, b);
  }

  /** Read through a method so TS does not narrow away concurrent nextFlush writes. */
  private readNextFlush(): FlushRequest | null {
    return this.nextFlush;
  }

  /**
   * Flushes all queued events belonging to `context`'s player in batches of up to `batchSize`.
   * Leaves other players' events untouched. Retries later on network/non-auth failures.
   * Rethrows auth failures (401/403) so the SDK can pause until a new token is supplied.
   * A keepalive remainder, or a detached orphan-only keepalive POST, reports 401/403
   * through `onAuthFailure` instead, and skips that callback when the context is obsolete.
   */
  flush(
    client: PopupClient,
    context: RequestContext,
    options?: SendEventsOptions,
    isEligible?: () => boolean,
    onAuthFailure?: (error: PopupHttpError) => void
  ): Promise<void> {
    this.cancelScheduledFlush();
    const request: FlushRequest = { client, context, options, isEligible, onAuthFailure };
    if (this.flushing) {
      this.nextFlush = request;
      if (
        this.inflightContext &&
        this.flushContextDiffers(this.inflightContext, request.context)
      ) {
        this.abortInflightSend();
      }
      if (options?.keepalive) {
        // pagehide cannot wait for the in-flight non-keepalive POST to settle.
        this.preferKeepalive = true;
        this.dispatchKeepaliveRemainder(request);
      }
      return this.flushing;
    }

    if (request.isEligible && !request.isEligible()) {
      return Promise.resolve();
    }

    const run = (async () => {
      try {
        let current: FlushRequest = request;
        while (true) {
          this.nextFlush = null;
          if (current.isEligible && !current.isEligible()) {
            logDebug('event flush skipped: session no longer eligible');
          } else {
            try {
              const active = current;
              await this.flushOnce(
                active.client,
                active.context,
                active.options,
                active.isEligible,
                active.onAuthFailure,
                () => this.keepaliveAuthIsObsolete(active)
              );
            } catch (error) {
              if (error instanceof PopupHttpError && error.isAuthFailure && !this.pendingReplacesAuth(current)) {
                // Swallow only when a pending flush replaces auth (e.g. setPlayerToken).
                // Same-token overlap must propagate 401/403 so the SDK can pause.
                throw error;
              }
            }
          }
          const queued = this.readNextFlush();
          if (!queued) break;
          if (queued.isEligible && !queued.isEligible()) {
            this.nextFlush = null;
            break;
          }
          current = queued;
          this.nextFlush = null;
        }
      } finally {
        this.flushing = null;
        this.preferKeepalive = false;
        this.handedOffIds.clear();
      }
    })();

    this.flushing = run;
    return run;
  }

  /**
   * True when a queued flush uses different credentials, so this 401/403 is stale.
   */
  private pendingReplacesAuth(request: FlushRequest): boolean {
    const pending = this.readNextFlush();
    if (!pending) return false;
    return this.ingestSessionDiffers(pending.context, request.context);
  }

  /** Obsolete when a newer token is pending, or the caller has already left this session. */
  private keepaliveAuthIsObsolete(request: FlushRequest): boolean {
    if (this.pendingReplacesAuth(request)) return true;
    return request.isEligible !== undefined && !request.isEligible();
  }

  /** Fire-and-forget keepalive POSTs for memory-only orphans (unload cannot wait on storage). */
  private dispatchKeepaliveOrphanBatches(request: FlushRequest): void {
    const { client, context, options, isEligible, onAuthFailure } = request;
    this.startDetachedOrphanBatches(
      client,
      context,
      options,
      isEligible,
      undefined,
      onAuthFailure,
      () => this.keepaliveAuthIsObsolete(request)
    );
  }

  private startDetachedOrphanBatches(
    client: PopupClient,
    context: RequestContext,
    options: SendEventsOptions | undefined,
    isEligible: (() => boolean) | undefined,
    signal: AbortSignal | undefined,
    onAuthFailure?: (error: PopupHttpError) => void,
    authFailureObsolete?: () => boolean
  ): void {
    for (;;) {
      const orphanEvents = this.takeKeepaliveOrphansFor(context, this.batchSize);
      if (orphanEvents.length === 0) return;
      if (isEligible && !isEligible()) {
        this.restoreKeepaliveOrphans(context, orphanEvents);
        return;
      }
      this.stageOrphanHandoff(context, orphanEvents);
      void client
        .sendEvents(context, orphanEvents, { ...options, keepalive: true, signal })
        .then(() => {
          this.clearOrphanHandoff(context, orphanEvents);
          this.acknowledgeOrphanDelivery(context, orphanEvents);
        })
        .catch((error: unknown) => {
          this.clearOrphanHandoff(context, orphanEvents);
          this.restoreKeepaliveOrphans(context, orphanEvents);
          if (error instanceof PopupHttpError && error.isAuthFailure) {
            if (authFailureObsolete?.()) {
              logDebug('keepalive orphan auth failure ignored for obsolete context', error);
              return;
            }
            logDebug(`keepalive orphan refused (${error.status}), pausing`);
            onAuthFailure?.(error);
            return;
          }
          logDebug('keepalive orphan batch failed, will retry later', error);
        });
    }
  }

  private startKeepaliveQueueBatch(request: FlushRequest, batch: QueuedRecord[]): void {
    const { client, context } = request;
    const events = batch.map((item) => item.event);
    for (const item of batch) {
      this.inflightIds.add(item.id);
      this.handedOffIds.add(item.id);
    }
    const sentIds = new Set(batch.map((item) => item.id));
    void client
      .sendEvents(context, events, { keepalive: true })
      .then(() => {
        try {
          withSyncStorageLock(this.storage, () => this.commitQueueWithoutSentIds(sentIds));
        } catch {
          logDebug('keepalive remainder could not commit queue removal');
        }
      })
      .catch((error: unknown) => {
        for (const id of sentIds) this.handedOffIds.delete(id);
        if (error instanceof PopupHttpError && error.isAuthFailure) {
          if (this.keepaliveAuthIsObsolete(request)) {
            logDebug('keepalive remainder auth failure ignored for obsolete context', error);
            return;
          }
          logDebug(`keepalive remainder refused (${error.status}), pausing`);
          request.onAuthFailure?.(error);
          return;
        }
        logDebug('keepalive remainder failed, will retry later', error);
      })
      .finally(() => {
        for (const id of sentIds) this.inflightIds.delete(id);
      });
  }

  /**
   * Synchronously starts keepalive POSTs for up to all bounded memory-backed queue batches.
   * When `fixedList` is set (initial unload flush), every batch starts before yielding.
   */
  private dispatchKeepaliveQueueRecords(request: FlushRequest, fixedList?: QueuedRecord[]): void {
    const { context } = request;
    const maxBatches = this.queuePersistenceDurable ? 1 : Number.POSITIVE_INFINITY;
    for (let dispatched = 0; dispatched < maxBatches; dispatched += 1) {
      const extras = fixedList
        ? fixedList.filter(
            (item) =>
              item.workspaceId === context.workspaceId &&
              item.playerId === context.playerId &&
              !this.handedOffIds.has(item.id)
          )
        : this.readQueue().filter(
            (item) =>
              this.eligibleForKeepaliveHandoff(item, context) && !this.handedOffIds.has(item.id)
          );
      const batch = extras.slice(0, this.batchSize);
      if (batch.length === 0) return;
      this.startKeepaliveQueueBatch(request, batch);
      if (extras.length <= this.batchSize) return;
    }
  }

  /**
   * Synchronously starts a keepalive POST for queued events that are not already
   * in the in-flight batch, so unload does not depend on the pending request surviving.
   */
  private dispatchKeepaliveRemainder(request: FlushRequest): void {
    this.dispatchKeepaliveOrphanBatches(request);
    this.dispatchKeepaliveQueueRecords(request);
  }

  private async flushOnce(
    client: PopupClient,
    context: RequestContext,
    options?: SendEventsOptions,
    isEligible?: () => boolean,
    onAuthFailure?: (error: PopupHttpError) => void,
    authFailureObsolete?: () => boolean
  ): Promise<void> {
    const matching = this.readQueue().filter(
      (item) =>
        item.workspaceId === context.workspaceId && item.playerId === context.playerId
    );
    const shouldUseKeepalive = (): boolean =>
      this.preferKeepalive || options?.keepalive === true;
    const request: FlushRequest = { client, context, options, isEligible, onAuthFailure };

    const sendAbort = new AbortController();
    this.inflightSendAbort = sendAbort;
    this.inflightContext = context;

    const sendOrphanBatchesAwaiting = async (): Promise<void> => {
      while (true) {
        const orphanEvents = this.takeKeepaliveOrphansFor(context, this.batchSize);
        if (orphanEvents.length === 0) return;
        if (isEligible && !isEligible()) {
          this.restoreKeepaliveOrphans(context, orphanEvents);
          return;
        }
        this.stageOrphanHandoff(context, orphanEvents);
        try {
          await client.sendEvents(context, orphanEvents, {
            ...options,
            keepalive: true,
            signal: sendAbort.signal
          });
          this.clearOrphanHandoff(context, orphanEvents);
          this.acknowledgeOrphanDelivery(context, orphanEvents);
        } catch (error) {
          this.clearOrphanHandoff(context, orphanEvents);
          this.restoreKeepaliveOrphans(context, orphanEvents);
          if (error instanceof PopupHttpError && error.isAuthFailure) {
            logDebug(`event send refused (${error.status}), pausing`);
            throw error;
          }
          logDebug('event send failed, will retry later', error);
          return;
        }
      }
    };

    try {
      if (shouldUseKeepalive()) {
        this.startDetachedOrphanBatches(
          client,
          context,
          options,
          isEligible,
          sendAbort.signal,
          onAuthFailure,
          authFailureObsolete
        );
      }

      if (matching.length === 0) {
        if (!shouldUseKeepalive()) {
          await sendOrphanBatchesAwaiting();
        }
        return;
      }

      if (shouldUseKeepalive() && !this.queuePersistenceDurable) {
        this.dispatchKeepaliveQueueRecords(request, matching);
        return;
      }

      for (let start = 0; start < matching.length; start += this.batchSize) {
        if (isEligible && !isEligible()) {
          logDebug('event flush stopped between batches: session no longer eligible');
          return;
        }
        const batch = matching
          .slice(start, start + this.batchSize)
          .filter((item) => {
            if (this.handedOffIds.has(item.id)) return false;
            // Memory-backed queues may still have ids marked in-flight from a detached
            // keepalive POST that has not settled; foreground flushes must retry them.
            if (this.inflightIds.has(item.id) && this.queuePersistenceDurable) return false;
            return true;
          });
        if (batch.length === 0) continue;
        for (const item of batch) this.inflightIds.add(item.id);
        const sentIds = new Set(batch.map((item) => item.id));
        const sendOptions = {
          ...(shouldUseKeepalive() ? { ...options, keepalive: true } : options),
          signal: sendAbort.signal
        };
        const orphanRoom = Math.max(0, this.batchSize - batch.length);
        const orphansTaken =
          orphanRoom > 0 ? this.takeKeepaliveOrphansFor(context, orphanRoom) : [];
        const payload = [...batch.map((item) => item.event), ...orphansTaken];
        if (orphansTaken.length > 0) {
          this.stageOrphanHandoff(context, orphansTaken);
        }
        try {
          await client.sendEvents(context, payload, sendOptions);
          if (orphansTaken.length > 0) {
            this.clearOrphanHandoff(context, orphansTaken);
            this.acknowledgeOrphanDelivery(context, orphansTaken);
          }
        } catch (error) {
          if (orphansTaken.length > 0) {
            this.clearOrphanHandoff(context, orphansTaken);
            this.restoreKeepaliveOrphans(context, orphansTaken);
          }
          for (const id of sentIds) this.inflightIds.delete(id);
          if (error instanceof PopupHttpError && error.isAuthFailure) {
            logDebug(`event send refused (${error.status}), pausing`);
            throw error;
          }
          logDebug('event send failed, will retry later', error);
          return;
        }

        try {
          await withAsyncStorageLock(this.storage, () => {
            this.commitQueueWithoutSentIds(sentIds);
          });
        } catch (error) {
          logDebug('event queue cleanup failed after send, will retry removal', error);
        } finally {
          for (const id of sentIds) this.inflightIds.delete(id);
        }
      }

      if (!shouldUseKeepalive()) {
        await sendOrphanBatchesAwaiting();
      } else {
        this.startDetachedOrphanBatches(
          client,
          context,
          options,
          isEligible,
          sendAbort.signal,
          onAuthFailure,
          authFailureObsolete
        );
      }
    } finally {
      this.inflightSendAbort = null;
      this.inflightContext = null;
    }
  }
}
