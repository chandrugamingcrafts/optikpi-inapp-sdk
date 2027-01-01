import { parsePopupColor } from './parser';
import {
  WEB_SDK_MODAL_MIN_HEIGHT_PX,
  WEB_SDK_MODAL_WIDTH_PX,
  type ResolvedWebAction,
  type ResolvedWebPopup,
  type WebContentLevel,
  type WebModalSize
} from './types';

export type ModalRenderCallbacks = {
  onButtonClick: (buttonIndex: number, action: ResolvedWebAction) => void;
  onImageTap: (action: { type: 'url'; value: string; openInNewTab: boolean }) => void;
  onDismiss: () => void;
};

export type ModalHandle = {
  host: HTMLElement;
  shadowRoot: ShadowRoot;
  destroy: () => void;
};

const MODAL_WIDTH_PX: Record<WebModalSize, number> = WEB_SDK_MODAL_WIDTH_PX;

const MODAL_MIN_HEIGHT_PX: Record<WebModalSize, number> = WEB_SDK_MODAL_MIN_HEIGHT_PX;

function webImageOnlyAspectRatio(size: WebModalSize): string {
  return size === 'lg' ? '16 / 9' : '4 / 5';
}

function webImageOnlyViewportWidthFactor(size: WebModalSize): number {
  return size === 'lg' ? 16 / 9 : 4 / 5;
}

/** Web image-only is always vertically centred; `webContentLevel` applies to modal copy only. */
function imageOnlyBackdropClass(): string {
  return 'optikpi-backdrop--align-center';
}

function isDarkHex(hex: string): boolean {
  const clean = hex.replace('#', '');
  if (clean.length < 6) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return r * 0.299 + g * 0.587 + b * 0.114 < 140;
}

function buildGradientBackground(url: string): string {
  const parts = url.slice('gradient:'.length).split(',');
  const fallback = '#98A2B3';
  const from = parsePopupColor(parts[0]) ?? fallback;
  const to = parsePopupColor(parts[1]) ?? from;
  return `linear-gradient(135deg, ${from}, ${to})`;
}

function createStillImageElement(
  doc: Document,
  image: { url: string; alt?: string },
  onTerminalFailure?: () => void
): HTMLElement {
  if (image.url.startsWith('gradient:')) {
    const div = doc.createElement('div');
    div.setAttribute('role', 'img');
    if (image.alt) {
      div.setAttribute('aria-label', image.alt);
    }
    div.setAttribute('data-testid', 'optikpi-image');
    div.className = 'optikpi-media';
    div.style.background = buildGradientBackground(image.url);
    return div;
  }

  const img = doc.createElement('img');
  img.src = image.url;
  img.alt = image.alt ?? '';
  img.setAttribute('data-testid', 'optikpi-image');
  img.className = 'optikpi-media';
  if (onTerminalFailure) {
    img.addEventListener('error', () => {
      if (!img.isConnected) return;
      img.remove();
      onTerminalFailure();
    });
  }
  return img;
}

function createCloseIconSvg(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS(ns, 'path');
  path.setAttribute(
    'd',
    'M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z'
  );
  svg.appendChild(path);
  return svg;
}

type ImageTapAction = { type: 'url'; value: string; openInNewTab: boolean };

function resolveVideoPosterUrl(
  video: { posterUrl?: string },
  stillImage?: { url: string }
): string | undefined {
  const explicit = video.posterUrl?.trim();
  if (explicit && !explicit.startsWith('gradient:')) {
    return explicit;
  }
  const still = stillImage?.url?.trim();
  if (still && !still.startsWith('gradient:')) {
    return still;
  }
  return undefined;
}

const STILL_IMAGE_PREFETCH_MS = 8000;

const MIN_VIDEO_REVEAL_SEC = 0.2;

function bindVideoPosterReveal(videoEl: HTMLVideoElement, posterOverlay: HTMLElement | null): void {
  let revealed = false;
  const reveal = () => {
    if (revealed) {
      return;
    }
    revealed = true;
    videoEl.classList.add('optikpi-media-video--playing');
    window.setTimeout(() => {
      if (posterOverlay?.isConnected) {
        posterOverlay.remove();
      }
    }, 100);
  };
  const isShortClip = () => {
    const duration = videoEl.duration;
    return Number.isFinite(duration) && duration > 0 && duration < MIN_VIDEO_REVEAL_SEC;
  };
  const maybeRevealFromPlayhead = () => {
    if (isShortClip()) {
      reveal();
      return;
    }
    if (videoEl.currentTime >= MIN_VIDEO_REVEAL_SEC) {
      reveal();
    }
  };
  const requestFrame =
    typeof videoEl.requestVideoFrameCallback === 'function'
      ? videoEl.requestVideoFrameCallback.bind(videoEl)
      : null;
  if (requestFrame) {
    const waitForPaintedFrame = () => {
      if (revealed) return;
      requestFrame(() => {
        reveal();
      });
    };
    videoEl.addEventListener('playing', () => {
      waitForPaintedFrame();
    });
  }
  videoEl.addEventListener('loadedmetadata', maybeRevealFromPlayhead);
  videoEl.addEventListener('playing', maybeRevealFromPlayhead);
  videoEl.addEventListener('timeupdate', maybeRevealFromPlayhead);
}

function preloadStillImage(win: Window, url: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const img = win.document.createElement('img');
    let settled = false;
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve();
    };
    const timer = win.setTimeout(done, timeoutMs);
    img.onload = () => {
      win.clearTimeout(timer);
      done();
    };
    img.onerror = () => {
      win.clearTimeout(timer);
      done();
    };
    img.src = url;
  });
}

/** Poster and still URLs to preload before showing (mirrors Flutter `_prefetchPopupStillImages`). */
export function collectResolvedWebPopupStillImageUrls(popup: ResolvedWebPopup): string[] {
  if (!popup.showMedia) {
    return [];
  }
  const urls = new Set<string>();
  if (popup.video?.url) {
    const poster = resolveVideoPosterUrl(popup.video, popup.image);
    if (poster) {
      urls.add(poster);
    }
  }
  const still = popup.image?.url?.trim();
  if (still && !still.startsWith('gradient:')) {
    urls.add(still);
  }
  return [...urls];
}

export function prefetchResolvedWebPopupStillImages(
  popup: ResolvedWebPopup,
  win: Window = globalThis.window,
  timeoutMs = STILL_IMAGE_PREFETCH_MS
): Promise<void> {
  const urls = collectResolvedWebPopupStillImageUrls(popup);
  if (urls.length === 0) {
    return Promise.resolve();
  }
  return Promise.all(urls.map((url) => preloadStillImage(win, url, timeoutMs))).then(() => undefined);
}

/**
 * Layers still (optional), autoplay video, and a poster image that stays on top until the first frame.
 */
function mountAutoplayVideo(
  doc: Document,
  mediaHost: HTMLElement,
  video: NonNullable<ResolvedWebPopup['video']>,
  stillImage: ResolvedWebPopup['image'],
  attachTap: ((el: HTMLElement, mediaLabel?: string) => void) | undefined,
  onVideoError: () => void,
  onBackingLost?: () => void
): void {
  const posterUrl = resolveVideoPosterUrl(video, stillImage);
  const stack = doc.createElement('div');
  stack.className = 'optikpi-media-stack';
  stack.setAttribute('data-testid', 'optikpi-media-stack');
  mediaHost.appendChild(stack);

  let backingAvailable = false;
  if (stillImage?.url) {
    backingAvailable = true;
    const backingEl = createStillImageElement(doc, stillImage, () => {
      backingAvailable = false;
      onBackingLost?.();
    });
    backingEl.classList.add('optikpi-media-backing');
    attachTap?.(backingEl, stillImage.alt);
    stack.appendChild(backingEl);
  }

  const videoEl = doc.createElement('video');
  videoEl.src = video.url;
  if (posterUrl) {
    videoEl.poster = posterUrl;
  }
  videoEl.preload = 'auto';
  videoEl.autoplay = true;
  videoEl.muted = true;
  videoEl.loop = video.loop;
  videoEl.playsInline = true;
  videoEl.setAttribute('autoplay', '');
  videoEl.setAttribute('muted', '');
  if (video.loop) {
    videoEl.setAttribute('loop', '');
  }
  videoEl.setAttribute('playsinline', '');
  videoEl.setAttribute('data-testid', 'optikpi-video');
  videoEl.className = 'optikpi-media optikpi-media-video';
  attachTap?.(videoEl, stillImage?.alt);

  let posterOverlay: HTMLElement | null = null;
  if (posterUrl) {
    posterOverlay = createStillImageElement(doc, { url: posterUrl, alt: stillImage?.alt ?? '' });
    posterOverlay.classList.add('optikpi-video-poster');
    attachTap?.(posterOverlay, stillImage?.alt);
  }

  videoEl.addEventListener('error', () => {
    if (!videoEl.isConnected) {
      return;
    }
    videoEl.remove();
    posterOverlay?.remove();
    onVideoError();
  });

  bindVideoPosterReveal(videoEl, posterOverlay);
  stack.appendChild(videoEl);
  if (posterOverlay) {
    stack.appendChild(posterOverlay);
  }
}

/**
 * Appends cover image or video (with optional still backing) inside `mediaHost`.
 */
function appendCoverMediaToHost(
  doc: Document,
  mediaHost: HTMLElement,
  popup: ResolvedWebPopup,
  attachTap: (el: HTMLElement, mediaLabel?: string) => void,
  onNoMedia: () => void
): void {
  if (popup.video?.url) {
    let videoFailed = false;
    let backingImageAvailable = Boolean(popup.image?.url);
    mountAutoplayVideo(
      doc,
      mediaHost,
      popup.video,
      popup.image,
      attachTap,
      () => {
        videoFailed = true;
        if (!backingImageAvailable) {
          onNoMedia();
        }
      },
      () => {
        backingImageAvailable = false;
        if (videoFailed) {
          onNoMedia();
        }
      }
    );
    return;
  }

  if (popup.image?.url) {
    const imgEl = createStillImageElement(doc, popup.image, onNoMedia);
    attachTap(imgEl, popup.image.alt);
    mediaHost.appendChild(imgEl);
  }
}

function attachTappableMedia(
  el: HTMLElement,
  label: string | undefined,
  tapAction: ImageTapAction,
  onImageTap: (action: ImageTapAction) => void
): void {
  el.classList.add('optikpi-media-tappable');
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  const ariaLabel = label?.trim();
  if (ariaLabel) el.setAttribute('aria-label', ariaLabel);
  else el.setAttribute('aria-label', 'Open link');

  const activate = (event: Event) => {
    event.stopPropagation();
    if (event instanceof KeyboardEvent && event.key === ' ') {
      event.preventDefault();
    }
    onImageTap(tapAction);
  };

  el.addEventListener('click', activate);
  el.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activate(event);
    }
  });
}

function collectFocusables(root: ShadowRoot): HTMLElement[] {
  const nodes = root.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
  );
  return Array.from(nodes);
}

function focusedInShadow(shadowRoot: ShadowRoot, host: HTMLElement): HTMLElement | null {
  const inner = shadowRoot.activeElement;
  if (inner && inner !== host) return inner as HTMLElement;
  return null;
}

function modalFocusFallback(shadowRoot: ShadowRoot): HTMLElement | null {
  return (
    shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-modal"]') ??
    shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-legacy-modal"]')
  );
}

function trapTabFocusInDialog(
  event: KeyboardEvent,
  shadowRoot: ShadowRoot,
  host: HTMLElement
): void {
  if (event.key !== 'Tab') return;

  const focusables = collectFocusables(shadowRoot);
  if (focusables.length === 0) {
    const dialog = modalFocusFallback(shadowRoot);
    if (!dialog) return;
    event.preventDefault();
    dialog.tabIndex = -1;
    dialog.focus();
    return;
  }

  const current = focusedInShadow(shadowRoot, host);
  if (!current || !focusables.includes(current)) {
    event.preventDefault();
    focusables[0]!.focus();
    return;
  }

  const index = focusables.indexOf(current);
  if (event.shiftKey) {
    if (index <= 0) {
      event.preventDefault();
      focusables[focusables.length - 1]!.focus();
    }
    return;
  }
  if (index >= focusables.length - 1) {
    event.preventDefault();
    focusables[0]!.focus();
  }
}

const SHADOW_STYLES = `
:host {
  all: initial;
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  -webkit-font-smoothing: antialiased;
}
*, *::before, *::after {
  box-sizing: border-box;
}
.optikpi-backdrop {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.optikpi-backdrop--align-start {
  align-items: flex-start;
}
.optikpi-backdrop--align-center {
  align-items: center;
}
.optikpi-backdrop--align-end {
  align-items: flex-end;
}
.optikpi-modal {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: min(var(--optikpi-modal-target-min, 0px), calc(100vh - 32px));
  overflow: hidden;
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 32px);
  box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.35);
}
.optikpi-modal--image-only {
  flex: 0 0 auto;
  min-height: 0;
  width: min(
    var(--optikpi-image-only-max-width),
    calc(100vw - 32px),
    calc((100vh - 32px) * var(--optikpi-image-only-viewport-width-factor))
  );
}
.optikpi-modal--legacy-stacked {
  color: inherit;
}
.optikpi-modal--legacy-stacked-band {
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.optikpi-modal--cover-media {
  min-height: 0;
  height: auto;
}
.optikpi-legacy-band {
  position: relative;
  width: 100%;
  flex-shrink: 1;
  min-height: 0;
  overflow: hidden;
}
.optikpi-legacy-band::before {
  content: '';
  display: block;
  padding-top: 56.25%;
}
.optikpi-modal--legacy-stacked-band[data-size='lg'] .optikpi-legacy-band {
  max-height: min(405px, max(112px, calc(100vh - 32px - 140px)));
}
.optikpi-modal--legacy-stacked-band[data-size='md'] .optikpi-legacy-band {
  max-height: min(315px, max(112px, calc(100vh - 32px - 140px)));
}
.optikpi-modal--legacy-stacked-band[data-size='sm'] .optikpi-legacy-band {
  max-height: min(225px, max(96px, calc(100vh - 32px - 140px)));
}
.optikpi-media-stack {
  position: absolute;
  inset: 0;
  z-index: 0;
  isolation: isolate;
}
.optikpi-media {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center;
  display: block;
}
.optikpi-media-backing {
  z-index: 0;
}
.optikpi-media-video {
  z-index: 1;
  background: transparent;
  opacity: 0;
}
.optikpi-media-video.optikpi-media-video--playing {
  opacity: 1;
}
.optikpi-video-poster {
  z-index: 2;
  pointer-events: auto;
}
.optikpi-media-tappable {
  cursor: pointer;
}
.optikpi-media-tappable:focus-visible {
  outline: 2px solid #ffffff;
  outline-offset: 2px;
}
.optikpi-overlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 1;
}
.optikpi-close {
  position: absolute;
  top: 8px;
  z-index: 20;
  width: 28px;
  height: 28px;
  border-radius: 9999px;
  border: none;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: opacity 150ms ease;
}
.optikpi-close:hover {
  opacity: 0.85;
}
.optikpi-close-right {
  right: 8px;
}
.optikpi-close-left {
  left: 8px;
}
.optikpi-content {
  position: relative;
  z-index: 10;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  padding: 40px 20px 20px;
  overflow-y: auto;
  overscroll-behavior: contain;
  pointer-events: none;
}
.optikpi-content-inner {
  pointer-events: auto;
}
.optikpi-content-inner--center {
  width: 100%;
  margin-top: auto;
  margin-bottom: auto;
}
.optikpi-content-inner--bottom {
  width: 100%;
  margin-top: auto;
}
.optikpi-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  overflow-wrap: break-word;
  word-break: break-word;
  white-space: pre-wrap;
}
.optikpi-body {
  margin: 6px 0 0;
  font-size: 14px;
  line-height: 1.5;
  opacity: 0.85;
  overflow-wrap: break-word;
  word-break: break-word;
  white-space: pre-wrap;
}
.optikpi-buttons {
  margin-top: 16px;
  display: flex;
  flex-direction: row;
  flex-wrap: wrap;
  justify-content: center;
  align-items: stretch;
  gap: 12px;
}
.optikpi-button {
  appearance: none;
  border-radius: 8px;
  font-family: inherit;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.25;
  padding: 10px 16px;
  cursor: pointer;
  text-align: center;
  white-space: normal;
  overflow-wrap: break-word;
  word-break: break-word;
  transition: opacity 150ms ease;
}
.optikpi-button:hover {
  opacity: 0.9;
}
.optikpi-button-single {
  min-width: 160px;
  padding: 10px 24px;
}
.optikpi-button-multi {
  flex: 1 1 calc(50% - 6px);
  min-width: 0;
}
`;

/** Renders Web image-only pop-ups (tappable media card + optional close). */
export function renderImageOnlyPopup(
  popup: ResolvedWebPopup,
  callbacks: ModalRenderCallbacks,
  doc: Document = globalThis.document
): ModalHandle {
  if (popup.layout !== 'imageOnly') {
    throw new Error('renderImageOnlyPopup expects layout imageOnly');
  }

  const host = doc.createElement('div');
  host.setAttribute('data-optikpi-inapp-host', '');
  const shadowRoot = host.attachShadow({ mode: 'open' });

  const style = doc.createElement('style');
  style.textContent = SHADOW_STYLES;
  shadowRoot.appendChild(style);

  const backdrop = doc.createElement('div');
  backdrop.className = `optikpi-backdrop ${imageOnlyBackdropClass()}`.trim();
  backdrop.setAttribute('data-testid', 'optikpi-backdrop');
  backdrop.style.background = `rgba(0, 0, 0, ${popup.theme.overlayOpacity})`;

  const modal = doc.createElement('div');
  modal.className = 'optikpi-modal optikpi-modal--image-only';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('data-testid', 'optikpi-modal');
  modal.setAttribute('data-layout', 'imageOnly');
  modal.setAttribute('data-size', popup.size);
  modal.setAttribute('data-content-level', String(popup.contentLevel));
  modal.style.setProperty('--optikpi-image-only-max-width', `${MODAL_WIDTH_PX[popup.size]}px`);
  modal.style.setProperty(
    '--optikpi-image-only-viewport-width-factor',
    String(webImageOnlyViewportWidthFactor(popup.size))
  );
  modal.style.aspectRatio = webImageOnlyAspectRatio(popup.size);
  modal.style.borderRadius = `${popup.theme.radius}px`;
  modal.style.background = 'transparent';

  let destroyed = false;
  let closeBtn: HTMLButtonElement | null = null;
  const previousFocus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    doc.removeEventListener('keydown', onKeyDown);
    host.remove();
    if (previousFocus?.isConnected) previousFocus.focus();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (destroyed) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      callbacks.onDismiss();
      return;
    }
    trapTabFocusInDialog(event, shadowRoot, host);
  };

  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop && popup.close.tapOutsideToClose) {
      callbacks.onDismiss();
    }
  });

  const attachTap = (el: HTMLElement, label?: string) => {
    if (!popup.imageTapAction) return;
    attachTappableMedia(el, label, popup.imageTapAction, callbacks.onImageTap);
  };

  if (popup.video?.url) {
    mountAutoplayVideo(doc, modal, popup.video, popup.image, attachTap, () => undefined);
  } else if (popup.image?.url) {
    const imgEl = createStillImageElement(doc, popup.image);
    attachTap(imgEl, popup.image.alt);
    modal.appendChild(imgEl);
  }

  if (popup.close.show) {
    closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.setAttribute('data-testid', 'optikpi-close');
    closeBtn.className = `optikpi-close ${
      popup.close.position === 'topLeft' ? 'optikpi-close-left' : 'optikpi-close-right'
    }`;
    closeBtn.style.background = 'rgba(0, 0, 0, 0.55)';
    closeBtn.style.color = '#FFFFFF';
    closeBtn.appendChild(createCloseIconSvg(doc));
    closeBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      callbacks.onDismiss();
    });
    modal.appendChild(closeBtn);
  }

  backdrop.appendChild(modal);
  shadowRoot.appendChild(backdrop);
  doc.addEventListener('keydown', onKeyDown);
  (doc.body ?? doc.documentElement).appendChild(host);

  queueMicrotask(() => {
    if (destroyed) return;
    if (closeBtn) {
      closeBtn.focus();
      return;
    }
    const tappable = shadowRoot.querySelector<HTMLElement>('.optikpi-media-tappable');
    if (tappable) {
      tappable.focus();
      return;
    }
    modal.tabIndex = -1;
    modal.focus();
  });

  return { host, shadowRoot, destroy };
}

/** Dispatches to modal or image-only Web renderer. */
export function renderWebPopup(
  popup: ResolvedWebPopup,
  callbacks: ModalRenderCallbacks,
  doc: Document = globalThis.document
): ModalHandle {
  if (popup.layout === 'imageOnly') {
    return renderImageOnlyPopup(popup, callbacks, doc);
  }
  return renderModalPopup(popup, callbacks, doc);
}

export function renderModalPopup(
  popup: ResolvedWebPopup,
  callbacks: ModalRenderCallbacks,
  doc: Document = globalThis.document
): ModalHandle {
  if (popup.layout === 'imageOnly') {
    return renderImageOnlyPopup(popup, callbacks, doc);
  }
  const host = doc.createElement('div');
  host.setAttribute('data-optikpi-inapp-host', '');
  const shadowRoot = host.attachShadow({ mode: 'open' });

  const style = doc.createElement('style');
  style.textContent = SHADOW_STYLES;
  shadowRoot.appendChild(style);

  const backdrop = doc.createElement('div');
  backdrop.className = 'optikpi-backdrop';
  backdrop.setAttribute('data-testid', 'optikpi-backdrop');
  backdrop.style.background = `rgba(0, 0, 0, ${popup.theme.overlayOpacity})`;

  const modal = doc.createElement('div');
  modal.className = 'optikpi-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute(
    'data-testid',
    popup.legacyStacked ? 'optikpi-legacy-modal' : 'optikpi-modal'
  );
  modal.setAttribute('data-size', popup.size);
  modal.setAttribute('data-content-level', String(popup.contentLevel));
  const hasBandMedia = Boolean(popup.video?.url || popup.image?.url);
  if (popup.legacyStacked) {
    modal.classList.add('optikpi-modal--legacy-stacked');
    if (hasBandMedia) {
      modal.classList.add('optikpi-modal--legacy-stacked-band');
    }
  } else if (popup.showMedia) {
    modal.classList.add('optikpi-modal--cover-media');
    modal.style.aspectRatio = `${MODAL_WIDTH_PX[popup.size]} / ${MODAL_MIN_HEIGHT_PX[popup.size]}`;
  }

  let foregroundColor = popup.showMedia ? '#FFFFFF' : popup.theme.text;
  modal.style.background = popup.theme.background;
  modal.style.color = foregroundColor;
  modal.style.width = `${MODAL_WIDTH_PX[popup.size]}px`;
  modal.style.setProperty('--optikpi-modal-target-min', `${MODAL_MIN_HEIGHT_PX[popup.size]}px`);
  modal.style.borderRadius = `${popup.theme.radius}px`;

  const secondaryButtons: HTMLButtonElement[] = [];
  let closeBtn: HTMLButtonElement | null = null;

  const applyForeground = (color: string, mediaPresent: boolean) => {
    foregroundColor = color;
    modal.style.color = color;
    for (const btn of secondaryButtons) {
      btn.style.color = color;
      btn.style.border = `1px solid ${color}55`;
    }
    if (closeBtn) {
      const darkSurface = mediaPresent || isDarkHex(popup.theme.background);
      closeBtn.style.background = darkSurface ? 'rgba(0, 0, 0, 0.4)' : 'rgba(255, 255, 255, 0.85)';
      closeBtn.style.color = darkSurface ? '#FFFFFF' : '#374151';
    }
  };

  let mediaOverlayEl: HTMLElement | null = null;
  const enterNoMediaState = () => {
    mediaOverlayEl?.remove();
    mediaOverlayEl = null;
    applyForeground(popup.theme.text, false);
  };

  let destroyed = false;
  const previousFocus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;

  const onKeyDown = (event: KeyboardEvent) => {
    if (destroyed) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      callbacks.onDismiss();
      return;
    }
    trapTabFocusInDialog(event, shadowRoot, host);
  };

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    doc.removeEventListener('keydown', onKeyDown);
    host.remove();
    if (previousFocus?.isConnected) {
      previousFocus.focus();
    }
  };

  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop && popup.close.tapOutsideToClose) {
      callbacks.onDismiss();
    }
  });

  const attachTap = (el: HTMLElement, mediaLabel?: string) => {
    if (!popup.imageTapAction) return;
    attachTappableMedia(el, mediaLabel, popup.imageTapAction, callbacks.onImageTap);
  };

  if (popup.legacyStacked && hasBandMedia) {
    const band = doc.createElement('div');
    band.className = 'optikpi-legacy-band';
    band.setAttribute('data-testid', 'optikpi-legacy-band');
    appendCoverMediaToHost(doc, band, popup, attachTap, () => undefined);
    modal.appendChild(band);
  } else if (popup.showMedia) {
    appendCoverMediaToHost(doc, modal, popup, attachTap, enterNoMediaState);
  }

  // Media overlay (skip at 0% — avoids compositing glitches over video/poster)
  if (popup.showMedia && popup.overlay && popup.overlay.opacity > 0) {
    mediaOverlayEl = doc.createElement('div');
    mediaOverlayEl.className = 'optikpi-overlay';
    mediaOverlayEl.setAttribute('data-testid', 'optikpi-overlay');
    mediaOverlayEl.style.background = popup.overlay.background;
    mediaOverlayEl.style.opacity = String(popup.overlay.opacity);
    modal.appendChild(mediaOverlayEl);
  }

  // Close button
  if (popup.close.show) {
    closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.setAttribute('data-testid', 'optikpi-close');
    const darkSurface =
      popup.showMedia ||
      (popup.legacyStacked && hasBandMedia) ||
      isDarkHex(popup.theme.background);
    closeBtn.className = `optikpi-close ${
      popup.close.position === 'topLeft' ? 'optikpi-close-left' : 'optikpi-close-right'
    }`;
    closeBtn.style.background = darkSurface ? 'rgba(0, 0, 0, 0.4)' : 'rgba(255, 255, 255, 0.85)';
    closeBtn.style.color = darkSurface ? '#FFFFFF' : '#374151';
    closeBtn.appendChild(createCloseIconSvg(doc));
    closeBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      callbacks.onDismiss();
    });
    modal.appendChild(closeBtn);
  }

  // Content area (webContentLevel: 1 = top, 2 = center, 3 = bottom)
  const contentEl = doc.createElement('div');
  contentEl.className = 'optikpi-content';
  contentEl.setAttribute('data-testid', 'optikpi-content');
  contentEl.style.justifyContent = 'flex-start';
  if (popup.legacyStacked) {
    contentEl.style.background = popup.theme.background;
    contentEl.style.color = popup.theme.text;
  }

  const contentInner = doc.createElement('div');
  contentInner.className =
    popup.contentLevel === 2
      ? 'optikpi-content-inner optikpi-content-inner--center'
      : popup.contentLevel === 3
        ? 'optikpi-content-inner optikpi-content-inner--bottom'
        : 'optikpi-content-inner';

  if (popup.title) {
    const titleEl = doc.createElement('h2');
    titleEl.className = 'optikpi-title';
    titleEl.setAttribute('data-testid', 'optikpi-title');
    titleEl.textContent = popup.title;
    contentInner.appendChild(titleEl);
  }

  if (popup.body) {
    const bodyEl = doc.createElement('p');
    bodyEl.className = 'optikpi-body';
    bodyEl.setAttribute('data-testid', 'optikpi-body');
    bodyEl.textContent = popup.body;
    contentInner.appendChild(bodyEl);
  }

  if (popup.buttons.length > 0) {
    const buttonsEl = doc.createElement('div');
    buttonsEl.className = 'optikpi-buttons';
    buttonsEl.setAttribute('data-testid', 'optikpi-buttons');

    const isSingle = popup.buttons.length === 1;
    popup.buttons.forEach((button) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = `optikpi-button ${isSingle ? 'optikpi-button-single' : 'optikpi-button-multi'}`;
      btn.setAttribute('data-testid', `optikpi-button-${button.sourceIndex}`);
      btn.textContent = button.label || 'Button';

      if (button.style === 'primary') {
        btn.style.background = popup.theme.primary;
        btn.style.color = '#FFFFFF';
        btn.style.border = 'none';
      } else {
        btn.style.background = 'transparent';
        btn.style.color = foregroundColor;
        btn.style.border = `1px solid ${foregroundColor}55`;
        secondaryButtons.push(btn);
      }

      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        // Report the delivered-array index, not the compacted render index.
        callbacks.onButtonClick(button.sourceIndex, button.action);
      });

      buttonsEl.appendChild(btn);
    });

    contentInner.appendChild(buttonsEl);
  }

  contentEl.appendChild(contentInner);
  modal.appendChild(contentEl);
  backdrop.appendChild(modal);
  shadowRoot.appendChild(backdrop);

  doc.addEventListener('keydown', onKeyDown);
  (doc.body ?? doc.documentElement).appendChild(host);

  queueMicrotask(() => {
    if (destroyed) return;
    const focusables = collectFocusables(shadowRoot);
    const target =
      closeBtn ??
      (focusables.find((el) => el.getAttribute('data-testid')?.startsWith('optikpi-button-')) ??
        null) ??
      (focusables.find((el) => el.classList.contains('optikpi-media-tappable')) ?? null);
    if (target) {
      target.focus();
      return;
    }
    modal.tabIndex = -1;
    modal.focus();
  });

  return { host, shadowRoot, destroy };
}
