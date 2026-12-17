import { parseFetchResponse } from './parser';
import type { PopupEvent, PopupFetchResult, RequestContext } from './types';
import { SDK_HEADER_VALUE } from './version';

export const DEFAULT_NEXT_CHECK_SEC = 300;
export const MIN_NEXT_CHECK_SEC = 30;
export const MAX_NEXT_CHECK_SEC = 86_400; // 24h

export function clampNextCheckAfterSec(sec: number | null | undefined): number {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) {
    return DEFAULT_NEXT_CHECK_SEC;
  }
  const rounded = Math.round(sec);
  return Math.min(MAX_NEXT_CHECK_SEC, Math.max(MIN_NEXT_CHECK_SEC, rounded));
}

export class PopupHttpError extends Error {
  readonly status: number;

  constructor(status: number, message?: string) {
    super(message ?? `HTTP ${status}`);
    this.name = 'PopupHttpError';
    this.status = status;
  }

  get isAuthFailure(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

export class PopupNetworkError extends Error {
  constructor(message?: string) {
    super(message ?? 'Request failed or timed out');
    this.name = 'PopupNetworkError';
  }
}

/** Upper bound on ingest POST lifetime so a stalled request cannot block later flushes. */
export const DEFAULT_INGEST_TIMEOUT_MS = 30_000;

function linkAbortSignals(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : typeof error === 'object' &&
        error !== null &&
        'name' in error &&
        (error as { name: string }).name === 'AbortError';
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

export type SendEventsOptions = {
  keepalive?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export class PopupClient {
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(fetchImpl?: typeof globalThis.fetch) {
    this.fetchImpl = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  private buildHeaders(context: RequestContext, extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${context.apiKey}`,
      'x-player-token': context.playerToken,
      'x-sdk-version': SDK_HEADER_VALUE,
      ...extra
    };
  }

  async fetchPopups(context: RequestContext): Promise<PopupFetchResult> {
    const url = `${normalizeBaseUrl(context.baseUrl)}/v1/inapp/popups`;
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.buildHeaders(context, { Accept: 'application/json' })
    });

    if (!response.ok) {
      throw new PopupHttpError(response.status, `GET /v1/inapp/popups failed with ${response.status}`);
    }

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return parseFetchResponse(body);
  }

  async sendEvents(
    context: RequestContext,
    events: PopupEvent[],
    options?: SendEventsOptions
  ): Promise<void> {
    if (events.length === 0) return;
    const url = `${normalizeBaseUrl(context.baseUrl)}/ingest/popup`;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_INGEST_TIMEOUT_MS;
    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs);
    const linkedSignals = [timeoutController.signal];
    if (options?.signal) {
      linkedSignals.push(options.signal);
    }
    const signal = linkAbortSignals(linkedSignals);

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: this.buildHeaders(context, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ events }),
        keepalive: options?.keepalive === true,
        signal
      });

      if (!response.ok) {
        throw new PopupHttpError(
          response.status,
          `POST /ingest/popup failed with ${response.status}`
        );
      }
    } catch (error) {
      if (isAbortError(error)) {
        throw new PopupNetworkError();
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }
}
