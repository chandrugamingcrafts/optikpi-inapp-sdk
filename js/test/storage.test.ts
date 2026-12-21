import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSafeStorage, EventQueue, ShownStore } from '../src/storage';

describe('createSafeStorage', () => {
  const originalLocalStorage = globalThis.localStorage;

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true
    });
  });

  it('keeps localStorage when the write probe hits quota but reads succeed', () => {
    const data = new Map<string, string>([
      [ShownStore.STORAGE_KEY, JSON.stringify(['pop_quota_read'])],
      [
        EventQueue.QUEUE_KEY,
        JSON.stringify([
          {
            id: 'q-1',
            workspaceId: 'w1',
            playerId: 'p1',
            event: {
              trackingId: 'trk_quota',
              type: 'click',
              at: '2026-10-28T09:20:02.000Z'
            }
          }
        ])
      ]
    ]);
    const ls = {
      get length() {
        return data.size;
      },
      clear() {
        data.clear();
      },
      key() {
        return null;
      },
      getItem(key: string) {
        return data.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        if (key === 'optikpi_inapp.__test__') {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        data.set(key, value);
      },
      removeItem(key: string) {
        data.delete(key);
      }
    };
    vi.stubGlobal('localStorage', ls);

    expect(createSafeStorage()).toBe(ls);

    const shown = new ShownStore();
    expect(shown.has('pop_quota_read')).toBe(true);
    shown.dispose();

    const queue = new EventQueue();
    expect(queue.size).toBe(1);
  });
});