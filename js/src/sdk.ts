import { clampNextCheckAfterSec, DEFAULT_NEXT_CHECK_SEC, PopupClient, PopupHttpError } from './client';
import { logDebug, logWarn, setDebugEnabled } from './log';
import { parsePopupContent, resolveWebPopup } from './parser';
import { readPlayerTokenClaims } from './playerToken';
import { prefetchResolvedWebPopupStillImages, renderWebPopup, type ModalHandle } from './renderer';
import { EventQueue, ShownStore, type StorageAdapter } from './storage';
import { isAllowedNavigationUrl } from './urlSafety';
import type {
  InAppPopup,
  OptikpiActionEvent,
  OptikpiInitOptions,
  PopupEvent,
  RequestContext,
  ResolvedWebAction
} from './types';

export type SdkInternalDeps = {
  storage?: StorageAdapter;
  document?: Document;
  window?: Window;
  now?: () => number;
  requestAnimationFrame?: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame?: (handle: number) => void;
};

export class OptikpiInAppController {
  private readonly shownStore: ShownStore;
  private readonly eventQueue: EventQueue;
  private readonly doc: Document;
  private readonly win: Window;
  private readonly now: () => number;
  private readonly requestAnimationFrame: (callback: FrameRequestCallback) => number;
  private readonly cancelAnimationFrame: (handle: number) => void;

  private client: PopupClient | null = null;
  /** apiKey/baseUrl from init; kept when the first player token is unreadable. */
  private setup: { apiKey: string; baseUrl: string } | null = null;
  private context: RequestContext | null = null;
  private onAction?: (event: OptikpiActionEvent) => void;
  private authPaused = false;
  private lastFetchAtMs = 0;
  private nextCheckAfterSec = DEFAULT_NEXT_CHECK_SEC;
  private activeModal: ModalHandle | null = null;
  /** Popup id rendered in `activeModal`, so teardown can avoid closing a newer modal. */
  private activePopupId: string | null = null;
  /** Popup waiting to be shown once the tab is visible and no modal is open. */
  private pendingPopup: { popup: InAppPopup; context: RequestContext } | null = null;
  /** Retries a claim that lost the storage mutex before anyone stored the popup id. */
  private claimRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private claimRetries = 0;
  private bfcacheClaimRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private bfcacheClaimRetries = 0;
  private listenersAttached = false;
  private autoDismissTimer: ReturnType<typeof setTimeout> | null = null;
  private impressionFrameId: number | null = null;
  /** Monotonic id so older in-flight popup GETs cannot overwrite newer fetch results. */
  private popupFetchGeneration = 0;
  /** Popup awaiting the second paint frame before impression is recorded. */
  private impressionPending: { popup: InAppPopup; context: RequestContext } | null = null;
  /** Provisional popup frozen into BFCache before impression confirmation. */
  private bfcacheSuspendedImpression: { popup: InAppPopup; context: RequestContext } | null = null;
  /** BFCache restore awaiting a busy shown-store mutex before reclaiming shown + impression. */
  private bfcacheClaimPending: { popup: InAppPopup; context: RequestContext } | null = null;
  /** User interaction on a contended BFCache reclaim — finalize impression after claim wins. */
  private bfcacheFinalizeAfterClaim: {
    popup: InAppPopup;
    context: RequestContext;
    earnedImpressionAt: string;
  } | null = null;
  /** Popup id frozen with the BFCache entry; used to avoid tearing down a later modal. */
  private bfcacheRestoredPopupId: string | null = null;

  private static readonly CLAIM_RETRY_MS = 50;
  /** Covers the shared mutex TTL so a busy lock does not wait for the next fetch. */
  private static readonly CLAIM_RETRY_LIMIT = 40;

  constructor(deps?: SdkInternalDeps) {
    this.shownStore = new ShownStore(deps?.storage);
    this.eventQueue = new EventQueue({ storage: deps?.storage });
    this.doc = deps?.document ?? globalThis.document;
    this.win = deps?.window ?? globalThis.window;
    this.now = deps?.now ?? (() => Date.now());
    this.requestAnimationFrame =
      deps?.requestAnimationFrame ?? ((callback) => this.win.requestAnimationFrame(callback));
    this.cancelAnimationFrame =
      deps?.cancelAnimationFrame ?? ((handle) => this.win.cancelAnimationFrame(handle));
  }

  private readonly handleVisibilityChange = (): void => {
    if (this.doc.visibilityState === 'hidden') {
      // Persist deferred events even after logout; network sends stay gated below.
      this.eventQueue.prepareForUnloadFlush();
      if (!this.context || !this.client || this.authPaused) return;
      void this.flushEvents({ keepalive: true });
      return;
    }
    if (!this.context || !this.client) return;
    if (this.doc.visibilityState === 'visible') {
      // Foreground is an explicit flush point, independent of popup fetch throttle.
      this.claimRetries = 0;
      void this.flushEvents();
      if (this.bfcacheClaimPending !== null) {
        this.resumeBfcacheClaimOnForeground();
      } else {
        this.tryPresentPending();
      }
      void this.fetchAndShowIfDue();
    }
  };

  private pageTransitionPersisted(event: Event): boolean {
    return 'persisted' in event && Boolean((event as PageTransitionEvent).persisted);
  }

  private readonly handlePageHide = (event: Event): void => {
    if (this.pageTransitionPersisted(event)) {
      this.stageEarnedBfcacheFinalizeForNavigation();
      this.suspendProvisionalImpressionForBfcache();
      return;
    }
    this.stageEarnedBfcacheFinalizeForNavigation();
    this.bfcacheSuspendedImpression = null;
    this.cancelPendingImpression();
    this.eventQueue.prepareForUnloadFlush();
    if (!this.context || !this.client || this.authPaused) return;
    void this.flushEvents({ keepalive: true });
  };

  private readonly handlePageShow = (event: Event): void => {
    if (!this.pageTransitionPersisted(event)) return;
    void this.resumeProvisionalImpressionAfterBfcache();
  };

  private suspendProvisionalImpressionForBfcache(): void {
    if (this.activePopupId) {
      this.bfcacheRestoredPopupId = this.activePopupId;
    }
    if (this.impressionPending) {
      this.bfcacheSuspendedImpression = { ...this.impressionPending };
      this.cancelPendingImpression();
    }
  }

  private resumeProvisionalImpressionAfterBfcache(): void {
    const suspended = this.bfcacheSuspendedImpression;
    if (!suspended || !this.activeModal) {
      this.bfcacheSuspendedImpression = null;
      return;
    }
    if (this.doc.visibilityState !== 'visible') {
      this.bfcacheClaimPending = suspended;
      this.bfcacheSuspendedImpression = null;
      return;
    }
    this.bfcacheSuspendedImpression = null;

    if (this.popupExpired(suspended.popup)) {
      this.abandonBfcacheRestoredModal();
      return;
    }

    const claim = this.shownStore.claimShown(
      suspended.popup.id,
      suspended.popup.expiresAt ?? null
    );
    if (claim === 'lost') {
      this.abandonBfcacheRestoredModal();
      return;
    }
    if (claim === 'contended') {
      this.bfcacheClaimPending = suspended;
      this.scheduleBfcacheClaimRetry();
      return;
    }
    this.scheduleImpressionAfterPaint(suspended.popup, suspended.context);
  }

  private clearBfcacheFinalizeState(
    finalize: { popup: InAppPopup; context: RequestContext }
  ): void {
    this.shownStore.clearStagedBfcacheEarnedImpression({
      workspaceId: finalize.context.workspaceId,
      playerId: finalize.context.playerId,
      popupId: finalize.popup.id
    });
    if (this.bfcacheFinalizeAfterClaim?.popup.id === finalize.popup.id) {
      this.bfcacheFinalizeAfterClaim = null;
    }
  }

  private popupFromStagedSnapshot(snapshot: {
    id: string;
    trackingId: string;
    createdAt: string;
    expiresAt?: string | null;
    content: InAppPopup['content'];
  }): InAppPopup {
    return {
      id: snapshot.id,
      trackingId: snapshot.trackingId,
      createdAt: new Date(snapshot.createdAt),
      expiresAt:
        snapshot.expiresAt === null || snapshot.expiresAt === undefined
          ? undefined
          : new Date(snapshot.expiresAt),
      content: snapshot.content
    };
  }

  private stageEarnedBfcacheFinalizeForNavigation(): void {
    const finalize = this.bfcacheFinalizeAfterClaim;
    if (!finalize) return;
    this.shownStore.stageBfcacheEarnedImpression({
      workspaceId: finalize.context.workspaceId,
      playerId: finalize.context.playerId,
      apiKey: finalize.context.apiKey,
      baseUrl: finalize.context.baseUrl,
      playerToken: finalize.context.playerToken,
      earnedImpressionAt: finalize.earnedImpressionAt,
      popup: {
        id: finalize.popup.id,
        trackingId: finalize.popup.trackingId,
        createdAt: finalize.popup.createdAt.toISOString(),
        expiresAt: finalize.popup.expiresAt?.toISOString() ?? null,
        content: finalize.popup.content
      }
    });
  }

  private resumeStagedEarnedBfcacheFinalize(): void {
    if (!this.context || this.bfcacheFinalizeAfterClaim !== null) return;
    const staged = this.shownStore.readStagedBfcacheEarnedImpression(
      this.context.workspaceId,
      this.context.playerId
    );
    if (!staged) return;
    const popup = this.popupFromStagedSnapshot({
      id: staged.popup.id,
      trackingId: staged.popup.trackingId,
      createdAt: staged.popup.createdAt,
      expiresAt: staged.popup.expiresAt,
      content: staged.popup.content as InAppPopup['content']
    });
    const context: RequestContext = {
      apiKey: staged.apiKey,
      playerToken: staged.playerToken,
      baseUrl: staged.baseUrl,
      workspaceId: staged.workspaceId,
      playerId: staged.playerId
    };
    this.shownStore.clearStagedBfcacheEarnedImpression({
      workspaceId: staged.workspaceId,
      playerId: staged.playerId,
      popupId: popup.id
    });
    this.bfcacheFinalizeAfterClaim = {
      popup,
      context,
      earnedImpressionAt: staged.earnedImpressionAt
    };
    this.bfcacheClaimPending = { popup, context };
    this.bfcacheRestoredPopupId = popup.id;
    this.resumeBfcacheClaimOnForeground();
  }

  /** Drops a BFCache-restored modal that can no longer reclaim its once-only shown id. */
  private abandonBfcacheRestoredModal(): void {
    const reclaimPopupId =
      this.bfcacheClaimPending?.popup.id ??
      this.bfcacheSuspendedImpression?.popup.id ??
      this.bfcacheRestoredPopupId;
    if (this.bfcacheClaimPending?.popup.id === reclaimPopupId) {
      this.bfcacheClaimPending = null;
    }
    if (this.bfcacheSuspendedImpression?.popup.id === reclaimPopupId) {
      this.bfcacheSuspendedImpression = null;
    }
    if (this.bfcacheRestoredPopupId === reclaimPopupId) {
      this.bfcacheRestoredPopupId = null;
    }
    const finalize = this.bfcacheFinalizeAfterClaim;
    if (finalize && reclaimPopupId && finalize.popup.id === reclaimPopupId) {
      this.clearBfcacheFinalizeState(finalize);
    }
    if (this.bfcacheClaimPending === null && this.bfcacheFinalizeAfterClaim === null) {
      this.cancelBfcacheClaimRetry();
    } else if (this.bfcacheClaimRetryTimer === null) {
      this.scheduleBfcacheClaimRetry();
    }
    if (reclaimPopupId && this.activePopupId === reclaimPopupId && this.activeModal) {
      this.closeActiveModal();
    }
  }

  private resumeBfcacheClaimOnForeground(): void {
    if (this.bfcacheClaimPending === null && this.bfcacheFinalizeAfterClaim === null) return;
    this.runBfcacheClaimRetries();
    if (
      (this.bfcacheClaimPending !== null || this.bfcacheFinalizeAfterClaim !== null) &&
      this.bfcacheClaimRetryTimer === null
    ) {
      this.scheduleBfcacheClaimRetry();
    }
  }

  private runBfcacheClaimRetries(): void {
    this.retryEarnedBfcacheFinalizeClaim();
    this.retryBfcacheShownClaim();
  }

  private retryEarnedBfcacheFinalizeClaim(): void {
    const finalize = this.bfcacheFinalizeAfterClaim;
    if (!finalize) return;
    if (this.doc.visibilityState !== 'visible') return;

    const claimExpiresAt = this.popupExpired(finalize.popup)
      ? null
      : finalize.popup.expiresAt ?? null;
    const claim = this.shownStore.claimShown(finalize.popup.id, claimExpiresAt);
    if (claim === 'contended') {
      this.scheduleBfcacheClaimRetry();
      return;
    }
    if (claim === 'lost') {
      this.clearBfcacheFinalizeState(finalize);
      return;
    }
    if (claim !== 'won') {
      this.clearBfcacheFinalizeState(finalize);
      return;
    }

    this.clearBfcacheFinalizeState(finalize);
    if (this.bfcacheClaimPending?.popup.id === finalize.popup.id) {
      this.bfcacheClaimPending = null;
    }
    this.recordImpressionAfterPaint(finalize.popup, finalize.context, {
      armAutoDismiss: false,
      at: finalize.earnedImpressionAt
    });
  }

  private scheduleBfcacheClaimRetry(): void {
    if (this.bfcacheClaimPending === null && this.bfcacheFinalizeAfterClaim === null) return;
    if (this.bfcacheClaimRetryTimer !== null) return;
    if (this.bfcacheClaimRetries >= OptikpiInAppController.CLAIM_RETRY_LIMIT) {
      logDebug('BFCache shown-claim retry left pending until the next foreground');
      return;
    }
    this.bfcacheClaimRetryTimer = setTimeout(() => {
      this.bfcacheClaimRetryTimer = null;
      this.bfcacheClaimRetries += 1;
      this.runBfcacheClaimRetries();
    }, OptikpiInAppController.CLAIM_RETRY_MS);
  }

  private cancelBfcacheClaimRetry(): void {
    if (this.bfcacheClaimRetryTimer !== null) {
      clearTimeout(this.bfcacheClaimRetryTimer);
      this.bfcacheClaimRetryTimer = null;
    }
    this.bfcacheClaimRetries = 0;
  }

  private retryBfcacheShownClaim(): void {
    const pending = this.bfcacheClaimPending;
    if (!pending) return;
    if (!this.activeModal) {
      if (this.bfcacheFinalizeAfterClaim?.popup.id !== pending.popup.id) {
        this.bfcacheClaimPending = null;
      }
      return;
    }
    if (this.doc.visibilityState !== 'visible') {
      return;
    }

    const earnedFinalize =
      this.bfcacheFinalizeAfterClaim?.popup.id === pending.popup.id
        ? this.bfcacheFinalizeAfterClaim
        : null;

    if (this.popupExpired(pending.popup) && earnedFinalize === null) {
      this.abandonBfcacheRestoredModal();
      return;
    }

    const claimExpiresAt =
      earnedFinalize && this.popupExpired(pending.popup) ? null : pending.popup.expiresAt ?? null;
    const claim = this.shownStore.claimShown(pending.popup.id, claimExpiresAt);
    if (claim === 'contended') {
      this.scheduleBfcacheClaimRetry();
      return;
    }
    if (claim === 'lost') {
      this.abandonBfcacheRestoredModal();
      return;
    }
    if (claim !== 'won') {
      this.bfcacheClaimPending = null;
      return;
    }

    this.bfcacheClaimPending = null;
    if (this.bfcacheFinalizeAfterClaim === null) {
      this.cancelBfcacheClaimRetry();
    }
    const finalize = earnedFinalize;
    if (finalize) {
      this.clearBfcacheFinalizeState(finalize);
      this.recordImpressionAfterPaint(finalize.popup, finalize.context, {
        armAutoDismiss: false,
        at: finalize.earnedImpressionAt
      });
      return;
    }
    if (this.activeModal) {
      this.scheduleImpressionAfterPaint(pending.popup, pending.context);
    }
  }

  private attachLifecycleListeners(): void {
    if (this.listenersAttached) return;
    this.doc?.addEventListener?.('visibilitychange', this.handleVisibilityChange);
    this.win?.addEventListener?.('pagehide', this.handlePageHide);
    this.win?.addEventListener?.('pageshow', this.handlePageShow);
    this.listenersAttached = true;
  }

  private detachLifecycleListeners(): void {
    if (!this.listenersAttached) return;
    this.doc?.removeEventListener?.('visibilitychange', this.handleVisibilityChange);
    this.win?.removeEventListener?.('pagehide', this.handlePageHide);
    this.win?.removeEventListener?.('pageshow', this.handlePageShow);
    this.listenersAttached = false;
  }

  async init(options: OptikpiInitOptions): Promise<void> {
    if (typeof options.debug === 'boolean') {
      setDebugEnabled(options.debug);
    }

    this.closeActiveModal();
    this.cancelClaimRetry();
    this.pendingPopup = null;
    this.onAction = options.onAction;
    this.client = new PopupClient(options.fetch);
    this.authPaused = false;
    this.lastFetchAtMs = 0;
    this.nextCheckAfterSec = DEFAULT_NEXT_CHECK_SEC;
    this.popupFetchGeneration = 0;

    if (!options.apiKey || !options.baseUrl) {
      logWarn('init requires non-empty apiKey and baseUrl');
      this.setup = null;
      this.context = null;
      this.detachLifecycleListeners();
      return;
    }

    this.setup = { apiKey: options.apiKey, baseUrl: options.baseUrl };

    const claims = readPlayerTokenClaims(options.playerToken);
    if (!claims) {
      logWarn('could not read sub/wid from playerToken; skipping fetch');
      this.context = null;
      this.authPaused = false;
      // Keep unload hooks so deferred enqueue retries can still be persisted on navigation.
      this.attachLifecycleListeners();
      return;
    }

    this.context = {
      apiKey: options.apiKey,
      playerToken: options.playerToken,
      baseUrl: options.baseUrl,
      workspaceId: claims.workspaceId,
      playerId: claims.playerId
    };

    this.attachLifecycleListeners();

    this.resumeStagedEarnedBfcacheFinalize();
    void this.flushEvents();
    if (this.authPaused) return;
    await this.fetchAndShow();
  }

  async setPlayerToken(playerToken: string): Promise<void> {
    if (!this.setup || !this.client) {
      logWarn('setPlayerToken called before init');
      return;
    }

    const claims = readPlayerTokenClaims(playerToken);
    if (!claims) {
      this.pauseAuthentication('could not read sub/wid from playerToken; pausing fetch');
      return;
    }

    const previous = this.context;
    const playerChanged =
      !previous ||
      claims.playerId !== previous.playerId ||
      claims.workspaceId !== previous.workspaceId;

    this.context = {
      apiKey: this.setup.apiKey,
      playerToken,
      baseUrl: this.setup.baseUrl,
      playerId: claims.playerId,
      workspaceId: claims.workspaceId
    };
    this.authPaused = false;
    if (playerChanged) {
      this.popupFetchGeneration += 1;
      this.closeActiveModal();
      this.cancelClaimRetry();
      this.pendingPopup = null;
      this.lastFetchAtMs = 0;
    }

    if (!previous) {
      this.attachLifecycleListeners();
    }

    this.resumeStagedEarnedBfcacheFinalize();
    this.tryPresentPending();
    this.eventQueue.retryPendingEnqueues();
    void this.flushEvents();
    if (this.authPaused) return;
    await this.fetchAndShow();
  }

  logout(): void {
    this.popupFetchGeneration += 1;
    this.closeActiveModal();
    if (this.bfcacheFinalizeAfterClaim === null) {
      this.cancelClaimRetry();
    } else {
      this.resumeBfcacheClaimOnForeground();
    }
    this.pendingPopup = null;
    this.eventQueue.cancelScheduledFlush();
    this.eventQueue.abortInflightSend();
    // Leave pagehide/hidden listeners in place so a mutex-deferred event can still
    // be written on navigation. context is cleared below, so those handlers do not send.
    this.setup = null;
    this.context = null;
    this.authPaused = false;
    this.lastFetchAtMs = 0;
    logDebug('logged out');
  }

  showTest(rawContent: unknown): ModalHandle | null {
    const content = parsePopupContent(rawContent);
    if (!content) {
      logWarn('showTest: invalid PopupContent');
      return null;
    }
    this.closeActiveModal();
    const resolved = resolveWebPopup(content);
    logDebug(
      `showTest: web layout=${resolved.layout} size=${resolved.size} showMedia=${resolved.showMedia} buttons=${resolved.buttons.length}`
    );
    void prefetchResolvedWebPopupStillImages(resolved, this.win);
    const handle = renderWebPopup(
      resolved,
      {
        onButtonClick: (_index, action) => {
          this.closeActiveModal();
          this.executeAction(action);
        },
        onImageTap: (tapAction) => {
          this.closeActiveModal();
          this.openUrl(tapAction.value, tapAction.openInNewTab);
        },
        onDismiss: () => {
          this.closeActiveModal();
        }
      },
      this.doc
    );
    this.activeModal = handle;
    this.activePopupId = null;
    return handle;
  }

  setDebug(enabled: boolean): void {
    setDebugEnabled(enabled);
  }

  private popupExpired(popup: InAppPopup): boolean {
    return Boolean(popup.expiresAt && popup.expiresAt.getTime() <= this.now());
  }

  private promoteBfcacheProvisionalForInteraction(): void {
    if (this.impressionPending) {
      if (this.popupExpired(this.impressionPending.popup)) {
        this.abandonBfcacheRestoredModal();
      }
      return;
    }
    if (this.bfcacheClaimPending !== null || this.bfcacheFinalizeAfterClaim !== null) {
      this.runBfcacheClaimRetries();
    }
    const source = this.bfcacheClaimPending ?? this.bfcacheSuspendedImpression;
    if (!source || this.impressionPending) return;
    if (this.popupExpired(source.popup)) {
      this.abandonBfcacheRestoredModal();
      return;
    }

    const claim = this.shownStore.claimShown(
      source.popup.id,
      source.popup.expiresAt ?? null
    );
    if (claim === 'lost') {
      this.abandonBfcacheRestoredModal();
      return;
    }
    if (claim === 'contended') {
      this.bfcacheFinalizeAfterClaim = {
        popup: source.popup,
        context: source.context,
        earnedImpressionAt: new Date(this.now()).toISOString()
      };
      this.bfcacheClaimPending = source;
      this.scheduleBfcacheClaimRetry();
      return;
    }
    if (claim === 'won') {
      this.bfcacheClaimPending = null;
      this.bfcacheSuspendedImpression = null;
    }
    this.impressionPending = { popup: source.popup, context: source.context };
  }

  private closeActiveModal(options?: { fromUserInteraction?: boolean }): void {
    this.bfcacheSuspendedImpression = null;
    if (options?.fromUserInteraction) {
      this.promoteBfcacheProvisionalForInteraction();
      this.confirmPendingImpressionIfNeeded();
      if (this.bfcacheFinalizeAfterClaim === null) {
        this.bfcacheClaimPending = null;
        this.cancelClaimRetry();
      }
    } else {
      if (this.bfcacheFinalizeAfterClaim === null) {
        this.bfcacheClaimPending = null;
        this.cancelClaimRetry();
      }
      this.cancelPendingImpression();
    }
    this.cancelAutoDismiss();
    if (this.activeModal) {
      this.activeModal.destroy();
      this.activeModal = null;
    }
    this.activePopupId = null;
  }

  private cancelImpressionFrames(): void {
    if (this.impressionFrameId !== null) {
      this.cancelAnimationFrame(this.impressionFrameId);
      this.impressionFrameId = null;
    }
  }

  private cancelPendingImpression(): void {
    this.cancelImpressionFrames();
    if (this.impressionPending) {
      this.shownStore.releaseShown(this.impressionPending.popup.id);
      this.impressionPending = null;
    }
  }

  private confirmPendingImpressionIfNeeded(): void {
    if (!this.impressionPending) {
      this.cancelImpressionFrames();
      return;
    }
    this.cancelImpressionFrames();
    const pending = this.impressionPending;
    this.impressionPending = null;

    if (!this.activeModal || this.doc.visibilityState !== 'visible') {
      this.shownStore.releaseShown(pending.popup.id);
      return;
    }
    if (this.popupExpired(pending.popup)) {
      this.shownStore.releaseShown(pending.popup.id);
      this.teardownActiveModalWithoutSideEffects();
      return;
    }

    this.trackEvent(
      {
        trackingId: pending.popup.trackingId,
        type: 'impression',
        at: new Date(this.now()).toISOString()
      },
      pending.context
    );
    this.scheduleAutoDismiss(pending.popup, pending.context);
  }

  private teardownActiveModalWithoutSideEffects(): void {
    this.cancelAutoDismiss();
    if (this.activeModal) {
      this.activeModal.destroy();
      this.activeModal = null;
    }
    this.activePopupId = null;
  }

  private recordImpressionAfterPaint(
    popup: InAppPopup,
    context: RequestContext,
    options?: { armAutoDismiss?: boolean; at?: string }
  ): void {
    this.trackEvent(
      {
        trackingId: popup.trackingId,
        type: 'impression',
        at: options?.at ?? new Date(this.now()).toISOString()
      },
      context
    );
    if (options?.armAutoDismiss !== false) {
      this.scheduleAutoDismiss(popup, context);
    }
  }

  private scheduleImpressionAfterPaint(popup: InAppPopup, context: RequestContext): void {
    this.cancelPendingImpression();
    this.impressionPending = { popup, context };

    this.impressionFrameId = this.requestAnimationFrame(() => {
      this.impressionFrameId = this.requestAnimationFrame(() => {
        this.impressionFrameId = null;
        const pending = this.impressionPending;
        this.impressionPending = null;

        if (!pending || !this.activeModal || this.doc.visibilityState !== 'visible') {
          if (pending) {
            this.shownStore.releaseShown(pending.popup.id);
          }
          return;
        }
        if (this.popupExpired(pending.popup)) {
          this.shownStore.releaseShown(pending.popup.id);
          this.teardownActiveModalWithoutSideEffects();
          return;
        }

        this.recordImpressionAfterPaint(pending.popup, pending.context);
      });
    });
  }

  private cancelAutoDismiss(): void {
    if (this.autoDismissTimer !== null) {
      clearTimeout(this.autoDismissTimer);
      this.autoDismissTimer = null;
    }
  }

  private scheduleAutoDismiss(popup: InAppPopup, context: RequestContext): void {
    this.cancelAutoDismiss();
    const sec = popup.content.autoDismissSec;
    if (sec === undefined || sec <= 0) return;

    this.autoDismissTimer = setTimeout(() => {
      this.autoDismissTimer = null;
      if (!this.activeModal || !this.context) return;
      this.closeActiveModal();
      this.trackEvent(
        {
          trackingId: popup.trackingId,
          type: 'dismiss',
          at: new Date(this.now()).toISOString()
        },
        context
      );
      this.tryPresentPending();
    }, sec * 1000);
  }

  private async fetchAndShowIfDue(): Promise<void> {
    if (!this.context || !this.client || this.authPaused) return;
    const elapsedSec = (this.now() - this.lastFetchAtMs) / 1000;
    if (this.lastFetchAtMs > 0 && elapsedSec < this.nextCheckAfterSec) {
      return;
    }
    await this.fetchAndShow();
  }

  private async fetchAndShow(): Promise<void> {
    if (!this.context || !this.client || this.authPaused) return;
    const currentContext = this.context;
    const fetchGeneration = ++this.popupFetchGeneration;

    try {
      const result = await this.client.fetchPopups(currentContext);
      // Guard against logout, player switch, or a newer overlapping fetch.
      if (this.context !== currentContext || fetchGeneration !== this.popupFetchGeneration) {
        return;
      }

      // Cooldown starts only after a successful response so failed due fetches
      // can retry at the next fetch moment instead of inheriting the prior interval.
      this.lastFetchAtMs = this.now();
      this.nextCheckAfterSec = clampNextCheckAfterSec(result.nextCheckAfterSec);
      void this.flushEvents();

      const candidate = this.selectNextPopup(result.popups);
      if (!candidate) return;

      if (this.doc.visibilityState !== 'visible') {
        if (this.deferPopup(candidate, currentContext)) {
          logDebug('deferred popup until document is visible');
        }
        return;
      }

      if (this.authPaused || this.context !== currentContext) {
        if (this.deferPopup(candidate, currentContext)) {
          logDebug('deferred popup until authentication resumes');
        }
        return;
      }

      await this.presentPopup(candidate, currentContext);
    } catch (error) {
      if (error instanceof PopupHttpError && error.isAuthFailure) {
        // Stale response bodies are dropped by generation, but auth refusal still
        // pauses when this request's session is current (overlap without token change).
        if (this.context === currentContext) {
          this.pauseAuthentication(
            `fetch refused with ${error.status}; pausing until new playerToken`
          );
        }
        return;
      }
      logDebug('fetch failed silently', error);
    }
  }

  private selectNextPopup(popups: InAppPopup[]): InAppPopup | null {
    const nowMs = this.now();
    const eligible = popups.filter((popup) => {
      if (this.shownStore.has(popup.id)) return false;
      if (popup.expiresAt && popup.expiresAt.getTime() <= nowMs) return false;
      return true;
    });
    if (eligible.length === 0) return null;
    eligible.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return eligible[0] ?? null;
  }

  /** True when logout, auth pause, or a player switch invalidated the popup's owning session. */
  private isPresentOwnerStale(owner: RequestContext): boolean {
    if (this.authPaused) return true;
    return this.activeContextForOwner(owner) === null;
  }

  /** Matches {@link selectNextPopup}: newer `createdAt` wins; tie-break on id for stable ordering. */
  private isNewerOrEqualDelivery(candidate: InAppPopup, incumbent: InAppPopup): boolean {
    const candidateMs = candidate.createdAt.getTime();
    const incumbentMs = incumbent.createdAt.getTime();
    if (candidateMs !== incumbentMs) {
      return candidateMs > incumbentMs;
    }
    return candidate.id.localeCompare(incumbent.id) >= 0;
  }

  private shouldReplacePendingPopup(candidate: InAppPopup): boolean {
    const existing = this.pendingPopup;
    if (!existing) {
      return true;
    }
    return this.isNewerOrEqualDelivery(candidate, existing.popup);
  }

  private deferPopup(popup: InAppPopup, context: RequestContext): boolean {
    // Auth pause only blocks presentation; the pending slot can still hold a delivery for resume.
    if (this.activeContextForOwner(context) === null) {
      return false;
    }
    if (!this.shouldReplacePendingPopup(popup)) {
      logDebug(
        `popup ${popup.id} not deferred; ${this.pendingPopup!.popup.id} is already pending with newer delivery`
      );
      return false;
    }
    this.pendingPopup = { popup, context };
    return true;
  }

  private releaseClaimAndMaybeDeferPopup(popup: InAppPopup, context: RequestContext): void {
    this.shownStore.releaseShown(popup.id);
    this.deferPopup(popup, context);
  }

  private async presentPopup(popup: InAppPopup, context: RequestContext): Promise<void> {
    // Keep the open interaction; defer the newly fetched popup until it finishes.
    if (this.activeModal) {
      if (this.deferPopup(popup, context)) {
        logDebug('deferred popup; active modal still open');
      }
      return;
    }

    if (this.doc.visibilityState !== 'visible') {
      if (this.deferPopup(popup, context)) {
        logDebug('deferred popup; document not visible');
      }
      return;
    }

    if (this.isPresentOwnerStale(context)) {
      logDebug(`popup ${popup.id} skipped; session no longer current`);
      return;
    }

    const resolved = resolveWebPopup(popup.content);
    // Prefetch before claiming shown so navigation during a slow load cannot orphan a claim.
    await prefetchResolvedWebPopupStillImages(resolved, this.win);

    if (this.isPresentOwnerStale(context)) {
      logDebug(`popup ${popup.id} skipped after prefetch; session no longer current`);
      return;
    }
    if (this.popupExpired(popup)) {
      logDebug(`popup ${popup.id} expired during prefetch`);
      return;
    }
    if (this.doc.visibilityState !== 'visible' || this.activeModal) {
      if (this.deferPopup(popup, context)) {
        if (this.activeModal) {
          logDebug(`popup ${popup.id} deferred; another modal opened during prefetch`);
        } else {
          logDebug('deferred popup; document not visible after prefetch');
        }
      }
      return;
    }

    // Claim before render so a second tab that lost the race never keeps a modal.
    const claim = this.shownStore.claimShown(popup.id, popup.expiresAt ?? null);
    if (claim === 'contended') {
      if (this.deferPopup(popup, context)) {
        this.scheduleClaimRetry();
        logDebug(`popup ${popup.id} deferred; storage busy`);
      }
      return;
    }
    this.cancelClaimRetry();
    if (claim !== 'won') {
      logDebug(`popup ${popup.id} already claimed`);
      return;
    }
    if (
      this.isPresentOwnerStale(context) ||
      this.doc.visibilityState !== 'visible' ||
      this.activeModal ||
      this.popupExpired(popup)
    ) {
      if (this.popupExpired(popup)) {
        this.shownStore.releaseShown(popup.id);
        logDebug(`popup ${popup.id} expired before render`);
        return;
      }
      this.releaseClaimAndMaybeDeferPopup(popup, context);
      return;
    }

    const handle = renderWebPopup(
      resolved,
      {
        onButtonClick: (buttonIndex, action) => {
          this.closeActiveModal({ fromUserInteraction: true });
          this.trackEvent(
            {
              trackingId: popup.trackingId,
              type: 'click',
              at: new Date(this.now()).toISOString(),
              buttonIndex
            },
            context
          );
          this.executeAction(action);
          this.tryPresentPending();
        },
        onImageTap: (tapAction) => {
          this.closeActiveModal({ fromUserInteraction: true });
          this.trackEvent(
            {
              trackingId: popup.trackingId,
              type: 'click',
              at: new Date(this.now()).toISOString()
            },
            context
          );
          this.openUrl(tapAction.value, tapAction.openInNewTab);
          this.tryPresentPending();
        },
        onDismiss: () => {
          this.closeActiveModal({ fromUserInteraction: true });
          this.trackEvent(
            {
              trackingId: popup.trackingId,
              type: 'dismiss',
              at: new Date(this.now()).toISOString()
            },
            context
          );
          this.tryPresentPending();
        }
      },
      this.doc
    );

    // Final visibility check after sync DOM work: only then is the popup "drawn".
    if (this.isPresentOwnerStale(context) || this.doc.visibilityState !== 'visible') {
      handle.destroy();
      this.releaseClaimAndMaybeDeferPopup(popup, context);
      logDebug('deferred popup after render; document not visible or session stale');
      return;
    }

    this.activeModal = handle;
    this.activePopupId = popup.id;
    this.scheduleImpressionAfterPaint(popup, context);
  }

  private scheduleClaimRetry(): void {
    if (this.claimRetryTimer !== null) return;
    if (this.claimRetries >= OptikpiInAppController.CLAIM_RETRY_LIMIT) {
      logDebug('shown-claim retry left pending until the next foreground');
      return;
    }
    this.claimRetryTimer = setTimeout(() => {
      this.claimRetryTimer = null;
      this.claimRetries += 1;
      this.tryPresentPending();
    }, OptikpiInAppController.CLAIM_RETRY_MS);
  }

  private cancelClaimRetry(): void {
    if (this.claimRetryTimer !== null) {
      clearTimeout(this.claimRetryTimer);
      this.claimRetryTimer = null;
    }
    this.claimRetries = 0;
  }

  private tryPresentPending(): void {
    if (!this.pendingPopup || this.activeModal || this.authPaused) return;
    if (this.doc.visibilityState !== 'visible') return;

    const pending = this.pendingPopup;
    this.pendingPopup = null;

    if (this.shownStore.has(pending.popup.id)) return;
    if (pending.popup.expiresAt && pending.popup.expiresAt.getTime() <= this.now()) return;

    const flushContext = this.activeContextForOwner(pending.context) ?? pending.context;
    void this.presentPopup(pending.popup, flushContext);
  }

  private pauseAuthentication(message?: string): void {
    this.authPaused = true;
    // A dismiss/click may have already scheduled a debounced POST with the refused token.
    this.eventQueue.cancelScheduledFlush();
    if (message) {
      logWarn(message);
    }
  }

  private trackEvent(event: PopupEvent, ownerContext: RequestContext): void {
    try {
      const owner = {
        workspaceId: ownerContext.workspaceId,
        playerId: ownerContext.playerId
      };
      const flushHint = this.client
        ? {
            client: this.client,
            owner,
            resolveContext: () => this.activeContextForOwner(ownerContext),
            onAuthFailure: (sentContext: RequestContext) => {
              if (this.context === sentContext) {
                this.pauseAuthentication();
              }
            },
            isEligible: () =>
              !this.authPaused && this.activeContextForOwner(ownerContext) !== null
          }
        : undefined;

      const enqueued = this.eventQueue.enqueue(event, owner, flushHint);
      if (!enqueued || !flushHint) return;

      this.eventQueue.scheduleFlushAfterEnqueue(flushHint);
    } catch (error) {
      // Tracking/persistence failures must not abort URL or custom CTA actions.
      logDebug('trackEvent failed', error);
    }
  }

  private activeContextForOwner(owner: {
    workspaceId: string;
    playerId: string;
  }): RequestContext | null {
    if (
      this.context &&
      this.context.workspaceId === owner.workspaceId &&
      this.context.playerId === owner.playerId
    ) {
      return this.context;
    }
    return null;
  }

  private async flushEvents(options?: { keepalive?: boolean }): Promise<void> {
    if (!this.context || !this.client || this.authPaused) return;
    const currentContext = this.context;
    const pauseIfStillCurrent = (status: number): void => {
      // Ignore refusals from a request whose token was already replaced.
      if (this.context === currentContext) {
        this.pauseAuthentication(
          `event ingest refused with ${status}; pausing until new playerToken`
        );
      }
    };
    try {
      await this.eventQueue.flush(
        this.client,
        currentContext,
        options,
        () => !this.authPaused && this.context === currentContext,
        (error) => {
          pauseIfStillCurrent(error.status);
        }
      );
    } catch (error) {
      if (error instanceof PopupHttpError && error.isAuthFailure) {
        pauseIfStillCurrent(error.status);
      }
    }
  }

  private executeAction(action: ResolvedWebAction): void {
    if (action.type === 'url') {
      this.openUrl(action.value, action.openInNewTab);
      return;
    }
    if (action.type === 'custom') {
      this.onAction?.({ customData: action.customData });
    }
  }

  private openUrl(url: string, openInNewTab: boolean): void {
    if (!url) return;
    if (!isAllowedNavigationUrl(url)) {
      logWarn('blocked navigation to disallowed URL scheme');
      return;
    }
    if (openInNewTab) {
      this.win.open(url, '_blank', 'noopener,noreferrer');
    } else {
      this.win.open(url, '_self');
    }
  }
}

const defaultController = new OptikpiInAppController();

export const OptikpiInApp = {
  init: (options: OptikpiInitOptions) => defaultController.init(options),
  setPlayerToken: (playerToken: string) => defaultController.setPlayerToken(playerToken),
  logout: () => defaultController.logout(),
  showTest: (content: unknown) => defaultController.showTest(content),
  setDebug: (enabled: boolean) => defaultController.setDebug(enabled)
};
