import type {
  InAppPopup,
  PopupAction,
  PopupButton,
  PopupButtonStyle,
  PopupClose,
  PopupClosePosition,
  PopupContent,
  PopupContentLevel,
  PopupCustomDataEntry,
  PopupDelivery,
  PopupFetchResult,
  PopupFullscreenBackground,
  PopupImage,
  PopupLayout,
  PopupMediaPlacement,
  PopupOverlay,
  PopupPosition,
  PopupSize,
  PopupTheme,
  PopupVideo,
  PopupWebAction,
  PopupWebImage,
  PopupWebTapAction,
  ResolvedWebAction,
  ResolvedWebOverlay,
  ResolvedWebPopup,
  WebContentLevel,
  WebModalSize
} from './types';
import { WEB_IMAGE_ONLY_SIZES, WEB_MODAL_SIZES } from './types';

type LayoutSpec = {
  layout: PopupLayout;
  sizes: readonly PopupSize[];
  positions?: readonly PopupPosition[];
  hasText: boolean;
  maxButtons: number;
  autoDismiss: boolean;
};

const LAYOUT_SPECS: Record<PopupLayout, LayoutSpec> = {
  modal: {
    layout: 'modal',
    sizes: ['sm', 'md', 'lg', 'iab_300x250'],
    hasText: true,
    maxButtons: 2,
    autoDismiss: false
  },
  fullscreen: {
    layout: 'fullscreen',
    sizes: ['lg'],
    hasText: true,
    maxButtons: 2,
    autoDismiss: false
  },
  bottomSheet: {
    layout: 'bottomSheet',
    sizes: ['sm', 'md', 'lg'],
    hasText: true,
    maxButtons: 2,
    autoDismiss: false
  },
  banner: {
    layout: 'banner',
    sizes: ['md', 'iab_320x50'],
    positions: ['top', 'bottom'],
    hasText: true,
    maxButtons: 1,
    autoDismiss: true
  },
  toast: {
    layout: 'toast',
    sizes: ['sm', 'md'],
    positions: ['topRight', 'bottomRight'],
    hasText: true,
    maxButtons: 1,
    autoDismiss: true
  },
  imageOnly: {
    layout: 'imageOnly',
    sizes: ['md', 'lg', 'iab_300x250'],
    hasText: false,
    maxButtons: 0,
    autoDismiss: false
  }
};

const DEFAULT_THEME: PopupTheme = {
  background: '#FFFFFF',
  text: '#101828',
  primary: '#7F56D9',
  overlayOpacity: 0.5,
  radius: 16
};

const DEFAULT_CLOSE: PopupClose = {
  show: true,
  position: 'topRight',
  tapOutsideToClose: true
};

const POPUP_LAYOUTS = new Set<string>(Object.keys(LAYOUT_SPECS));
const POPUP_SIZES = new Set<string>(['sm', 'md', 'lg', 'iab_300x250', 'iab_320x50']);
const POPUP_POSITIONS = new Set<string>(['top', 'bottom', 'center', 'topRight', 'bottomRight']);
const ACTION_TYPES = new Set<string>(['deeplink', 'url', 'dismiss', 'custom']);
const BUTTON_STYLES = new Set<string>(['primary', 'secondary']);
const CLOSE_POSITIONS = new Set<string>(['topRight', 'topLeft']);
const DELIVERY_UNITS = new Set<string>(['minutes', 'hours', 'days']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Parses `#RGB`, `#RRGGBB`, or `#RRGGBBAA` into normalized uppercase `#RRGGBB` or `#RRGGBBAA`.
 * Returns null if invalid.
 */
export function parsePopupColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('#')) return null;
  let hex = trimmed.slice(1);
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  if (hex.length === 3) {
    hex = hex
      .split('')
      .map((c) => `${c}${c}`)
      .join('');
  }
  if (hex.length === 6) {
    return `#${hex.toUpperCase()}`;
  }
  if (hex.length === 8) {
    const upper = hex.toUpperCase();
    return upper.endsWith('FF') ? `#${upper.slice(0, 6)}` : `#${upper}`;
  }
  return null;
}

function parseCustomData(value: unknown): PopupCustomDataEntry[] {
  if (!Array.isArray(value)) return [];
  const map = new Map<string, string>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const rawKey = asString(item.key);
    const val = asString(item.value);
    const key = rawKey?.trim();
    if (key && key.length > 0 && val !== undefined) {
      map.set(key, val);
    }
  }
  const entries: PopupCustomDataEntry[] = [];
  for (const [key, val] of map.entries()) {
    entries.push({ key, value: val });
  }
  return entries;
}

function parseAction(value: unknown): PopupAction | null {
  if (!isRecord(value)) return null;
  const rawType = asString(value.type);
  if (!rawType || !ACTION_TYPES.has(rawType)) return null;
  const type = rawType as PopupAction['type'];

  if (type === 'custom') {
    const customData = parseCustomData(value.customData);
    if (customData.length === 0) {
      return { type: 'dismiss' };
    }
    return { type: 'custom', customData };
  }

  if (type === 'dismiss') {
    return { type: 'dismiss' };
  }

  const trimmed = asString(value.value)?.trim();
  if (!trimmed) {
    return { type: 'dismiss' };
  }
  return { type, value: trimmed };
}

function parseWebAction(value: unknown): PopupWebAction | undefined {
  if (!isRecord(value)) return undefined;
  const rawType = asString(value.type);
  if (rawType === 'dismiss') {
    return { type: 'dismiss' };
  }
  if (rawType === 'url') {
    const trimmed = asString(value.value)?.trim();
    if (!trimmed) {
      return { type: 'dismiss' };
    }
    const openInNewTab = typeof value.openInNewTab === 'boolean' ? value.openInNewTab : undefined;
    return openInNewTab !== undefined
      ? { type: 'url', value: trimmed, openInNewTab }
      : { type: 'url', value: trimmed };
  }
  return undefined;
}

function parseWebTapAction(value: unknown): PopupWebTapAction | undefined {
  if (!isRecord(value)) return undefined;
  if (asString(value.type) !== 'url') return undefined;
  const trimmed = asString(value.value)?.trim();
  if (!trimmed) return undefined;
  const openInNewTab = typeof value.openInNewTab === 'boolean' ? value.openInNewTab : undefined;
  return openInNewTab !== undefined
    ? { type: 'url', value: trimmed, openInNewTab }
    : { type: 'url', value: trimmed };
}

function parseButton(value: unknown, sourceIndex: number): PopupButton | null {
  if (!isRecord(value)) return null;
  const action = parseAction(value.action);
  if (!action) return null;
  const label = asString(value.label) ?? '';
  const rawStyle = asString(value.style);
  const style: PopupButtonStyle =
    rawStyle && BUTTON_STYLES.has(rawStyle) ? (rawStyle as PopupButtonStyle) : 'primary';
  const webAction = parseWebAction(value.webAction);
  const button: PopupButton = { label, style, action, sourceIndex };
  if (webAction) {
    button.webAction = webAction;
  }
  return button;
}

function parseImage(value: unknown): PopupImage | undefined {
  if (!isRecord(value)) return undefined;
  const url = asString(value.url)?.trim();
  if (!url) return undefined;
  const image: PopupImage = { url };
  const alt = asString(value.alt);
  if (alt !== undefined) {
    image.alt = alt;
  }
  const tapAction = parseAction(value.tapAction);
  if (tapAction) {
    image.tapAction = tapAction;
  }
  const webTapAction = parseWebTapAction(value.webTapAction);
  if (webTapAction) {
    image.webTapAction = webTapAction;
  }
  return image;
}

function parseWebImage(value: unknown): PopupWebImage | undefined {
  if (!isRecord(value)) return undefined;
  const url = asString(value.url)?.trim();
  if (!url) return undefined;
  const alt = asString(value.alt);
  return alt !== undefined ? { url, alt } : { url };
}

function parseVideo(value: unknown): PopupVideo | undefined {
  if (!isRecord(value)) return undefined;
  const url = asString(value.url)?.trim();
  if (!url) return undefined;
  const posterUrl = asString(value.posterUrl)?.trim();
  const loop = typeof value.loop === 'boolean' ? value.loop : true;
  const video: PopupVideo = {
    url,
    loop,
    muted: true
  };
  if (posterUrl) {
    video.posterUrl = posterUrl;
  }
  return video;
}

function parseOverlay(value: unknown): PopupOverlay | undefined {
  if (!isRecord(value)) return undefined;
  const mode =
    value.mode === 'solid' || value.mode === 'gradient' ? value.mode : undefined;
  const color = asString(value.color)?.trim() || undefined;
  const endColor = asString(value.endColor)?.trim() || undefined;
  const angle = asFiniteNumber(value.angle);
  const css = asString(value.css)?.trim() || undefined;
  const rawOpacity = asFiniteNumber(value.opacity);
  const opacity = rawOpacity !== undefined ? clamp(rawOpacity, 0, 1) : undefined;

  if (!mode && !color && !css) {
    return undefined;
  }

  const overlay: PopupOverlay = {};
  if (mode) overlay.mode = mode;
  if (color) overlay.color = color;
  if (endColor) overlay.endColor = endColor;
  if (angle !== undefined) overlay.angle = angle;
  if (css) overlay.css = css;
  if (opacity !== undefined) overlay.opacity = opacity;
  return overlay;
}

function parseFullscreenBackground(value: unknown): PopupFullscreenBackground | undefined {
  if (value === 'image' || value === 'video' || value === 'color') {
    return value;
  }
  return undefined;
}

/** Clears stale `fullscreenBackground: color` on modals that still deliver full-bleed media. */
function normalizeFullscreenBackgroundForDelivery(
  layout: PopupLayout,
  explicit: PopupFullscreenBackground | undefined,
  placement: PopupMediaPlacement | undefined,
  overlay: PopupOverlay | undefined,
  image: PopupImage | undefined,
  video: PopupVideo | undefined
): PopupFullscreenBackground | undefined {
  if (layout !== 'modal') {
    return explicit;
  }
  const hasMedia = Boolean(image?.url || video?.url);
  if (!hasMedia || explicit !== 'color') {
    return explicit;
  }
  if (placement !== 'background' && overlay == null) {
    return explicit;
  }
  return undefined;
}

function parseClose(value: unknown): PopupClose {
  if (!isRecord(value)) return { ...DEFAULT_CLOSE };
  const rawPos = asString(value.position);
  const position: PopupClosePosition =
    rawPos && CLOSE_POSITIONS.has(rawPos) ? (rawPos as PopupClosePosition) : DEFAULT_CLOSE.position;
  return {
    show: typeof value.show === 'boolean' ? value.show : DEFAULT_CLOSE.show,
    position,
    tapOutsideToClose:
      typeof value.tapOutsideToClose === 'boolean'
        ? value.tapOutsideToClose
        : DEFAULT_CLOSE.tapOutsideToClose
  };
}

function parseTheme(value: unknown): PopupTheme {
  if (!isRecord(value)) return { ...DEFAULT_THEME };
  const opacity = asFiniteNumber(value.overlayOpacity);
  const radius = asFiniteNumber(value.radius);
  return {
    background: parsePopupColor(value.background) ?? DEFAULT_THEME.background,
    text: parsePopupColor(value.text) ?? DEFAULT_THEME.text,
    primary: parsePopupColor(value.primary) ?? DEFAULT_THEME.primary,
    overlayOpacity: opacity !== undefined ? clamp(opacity, 0, 1) : DEFAULT_THEME.overlayOpacity,
    radius: radius !== undefined && radius >= 0 ? radius : DEFAULT_THEME.radius
  };
}

function parseDelivery(value: unknown): PopupDelivery | undefined {
  if (!isRecord(value)) return undefined;
  const af = value.availableFor;
  if (!isRecord(af)) return undefined;
  const num = asFiniteNumber(af.value);
  const unit = asString(af.unit);
  if (num === undefined || !unit || !DELIVERY_UNITS.has(unit)) return undefined;
  const delivery: PopupDelivery = {
    availableFor: {
      value: num,
      unit: unit as PopupDelivery['availableFor']['unit']
    }
  };
  const customEndsAt = asString(value.customEndsAt);
  if (customEndsAt !== undefined) delivery.customEndsAt = customEndsAt;
  const timeZone = asString(value.timeZone);
  if (timeZone !== undefined) delivery.timeZone = timeZone;
  return delivery;
}

/**
 * Library stores content as `{ "popup": { ... }, "mergeTags": [], ... }`.
 * The SDK contract is the inner `popup` object, so unwrap it when `layout`
 * is not present at the top level.
 */
function unwrapPopupEnvelope(value: unknown): unknown {
  if (!isRecord(value) || value.layout !== undefined) {
    return value;
  }
  if (isRecord(value.popup)) {
    return value.popup;
  }
  if (isRecord(value.content)) {
    return value.content;
  }
  return value;
}

function jsonHasWebModalConfiguration(
  json: Record<string, unknown>,
  layout: PopupLayout,
  webLayout: 'modal' | 'imageOnly' | undefined
): boolean {
  if (layout !== 'imageOnly') return false;
  if (webLayout === 'modal') return true;
  if (webLayout === 'imageOnly') return false;
  const webImageUrl = isRecord(json.webImage) ? asString(json.webImage.url) : undefined;
  const webVideoUrl = isRecord(json.webVideo) ? asString(json.webVideo.url) : undefined;
  const webSize = asString(json.webSize);
  const rawWebContentLevel = json.webContentLevel;
  const hasWebContentLevel =
    rawWebContentLevel === 1 || rawWebContentLevel === 2 || rawWebContentLevel === 3;
  return Boolean(
    (webImageUrl && webImageUrl.length > 0) ||
      (webVideoUrl && webVideoUrl.length > 0) ||
      webSize ||
      hasWebContentLevel
  );
}

/**
 * Parses a PopupContent object according to the shared contract rules
 * (`contract/fixtures/content-cases.json`) plus web & rich media fields.
 * Returns null if the content is unusable (non-object, version != 1, unknown layout).
 */
export function parsePopupContent(input: unknown): PopupContent | null {
  const json = unwrapPopupEnvelope(input);
  if (!isRecord(json)) return null;

  const rawVersion = json.version;
  if (rawVersion !== undefined && rawVersion !== null && rawVersion !== 1) {
    return null;
  }

  const rawLayout = asString(json.layout);
  if (!rawLayout || !POPUP_LAYOUTS.has(rawLayout)) {
    return null;
  }
  const layout = rawLayout as PopupLayout;
  const spec = LAYOUT_SPECS[layout];

  const rawSize = asString(json.size);
  const size: PopupSize =
    rawSize && POPUP_SIZES.has(rawSize) && spec.sizes.includes(rawSize as PopupSize)
      ? (rawSize as PopupSize)
      : spec.sizes[0]!;

  let position: PopupPosition | undefined;
  if (spec.positions) {
    const rawPosition = asString(json.position);
    position =
      rawPosition &&
      POPUP_POSITIONS.has(rawPosition) &&
      spec.positions.includes(rawPosition as PopupPosition)
        ? (rawPosition as PopupPosition)
        : spec.positions[0]!;
  }

  const webLayout: 'modal' | 'imageOnly' | undefined =
    json.webLayout === 'modal' || json.webLayout === 'imageOnly' ? json.webLayout : undefined;
  const imageOnlyUsesWebModal = jsonHasWebModalConfiguration(json, layout, webLayout);
  const maxButtons = imageOnlyUsesWebModal ? LAYOUT_SPECS.modal.maxButtons : spec.maxButtons;

  const rawButtons = Array.isArray(json.buttons) ? json.buttons : [];
  const buttons: PopupButton[] = [];
  for (let i = 0; i < rawButtons.length; i++) {
    if (buttons.length >= maxButtons) break;
    const parsed = parseButton(rawButtons[i], i);
    if (parsed) {
      buttons.push(parsed);
    }
  }

  let autoDismissSec: number | undefined;
  if (spec.autoDismiss) {
    const rawAuto = asFiniteNumber(json.autoDismissSec);
    if (rawAuto !== undefined && rawAuto > 0) {
      autoDismissSec = Math.ceil(rawAuto);
    }
  }

  const image = parseImage(json.image);
  const video = parseVideo(json.video);
  const preservesTextForWebModal = spec.hasText || imageOnlyUsesWebModal;
  const title = preservesTextForWebModal ? asString(json.title) : undefined;
  const body = preservesTextForWebModal ? asString(json.body) : undefined;
  const close = parseClose(json.close);
  const theme = parseTheme(json.theme);
  const mergeTags = Array.isArray(json.mergeTags)
    ? json.mergeTags.filter((item): item is string => typeof item === 'string')
    : undefined;
  const delivery = parseDelivery(json.delivery);

  const mediaPlacement: PopupMediaPlacement | undefined =
    json.mediaPlacement === 'background' || json.mediaPlacement === 'modal'
      ? json.mediaPlacement
      : undefined;

  const webMediaPlacement: PopupMediaPlacement | undefined =
    json.webMediaPlacement === 'background' || json.webMediaPlacement === 'modal'
      ? json.webMediaPlacement
      : undefined;

  const explicitFullscreenBackground = parseFullscreenBackground(json.fullscreenBackground);
  const explicitWebFullscreenBackground = parseFullscreenBackground(json.webFullscreenBackground);
  const overlay = parseOverlay(json.overlay);
  const webOverlay = parseOverlay(json.webOverlay);

  const fullscreenBackground = normalizeFullscreenBackgroundForDelivery(
    layout,
    explicitFullscreenBackground,
    mediaPlacement,
    overlay,
    image,
    video
  );

  const showTextAndButtons =
    typeof json.showTextAndButtons === 'boolean' ? json.showTextAndButtons : undefined;
  const webShowTextAndButtons =
    typeof json.webShowTextAndButtons === 'boolean' ? json.webShowTextAndButtons : undefined;
  const contentTextRequired =
    typeof json.contentTextRequired === 'boolean' ? json.contentTextRequired : undefined;
  const webVideoDisabled = json.webVideoDisabled === true ? true : undefined;

  const rawContentLevel = json.contentLevel;
  const contentLevel: PopupContentLevel | undefined =
    rawContentLevel === 1 ||
    rawContentLevel === 2 ||
    rawContentLevel === 3 ||
    rawContentLevel === 4
      ? rawContentLevel
      : undefined;

  const rawWebSize = asString(json.webSize);
  const webSize: PopupSize | undefined =
    rawWebSize && POPUP_SIZES.has(rawWebSize) ? (rawWebSize as PopupSize) : undefined;

  const webContentLevel: WebContentLevel | undefined =
    json.webContentLevel === 1 || json.webContentLevel === 2 || json.webContentLevel === 3
      ? json.webContentLevel
      : undefined;

  const webImage = parseWebImage(json.webImage);
  const webVideo = parseVideo(json.webVideo);

  const content: PopupContent = {
    version: 1,
    layout,
    size,
    buttons,
    close,
    theme
  };

  if (position !== undefined) content.position = position;
  if (image !== undefined) content.image = image;
  if (video !== undefined) content.video = video;
  if (title !== undefined) content.title = title;
  if (body !== undefined) content.body = body;
  if (autoDismissSec !== undefined) content.autoDismissSec = autoDismissSec;
  if (mergeTags !== undefined) content.mergeTags = mergeTags;
  if (delivery !== undefined) content.delivery = delivery;
  if (mediaPlacement !== undefined) content.mediaPlacement = mediaPlacement;
  if (webMediaPlacement !== undefined) content.webMediaPlacement = webMediaPlacement;
  if (fullscreenBackground !== undefined) content.fullscreenBackground = fullscreenBackground;
  if (explicitWebFullscreenBackground !== undefined) {
    content.webFullscreenBackground = explicitWebFullscreenBackground;
  }
  if (overlay !== undefined) content.overlay = overlay;
  if (webOverlay !== undefined) content.webOverlay = webOverlay;
  if (showTextAndButtons !== undefined) content.showTextAndButtons = showTextAndButtons;
  if (webShowTextAndButtons !== undefined) content.webShowTextAndButtons = webShowTextAndButtons;
  if (contentTextRequired !== undefined) content.contentTextRequired = contentTextRequired;
  if (webVideoDisabled !== undefined) content.webVideoDisabled = webVideoDisabled;
  if (contentLevel !== undefined) content.contentLevel = contentLevel;
  if (webLayout !== undefined) content.webLayout = webLayout;
  if (webSize !== undefined) content.webSize = webSize;
  if (webContentLevel !== undefined) content.webContentLevel = webContentLevel;
  if (webImage !== undefined) content.webImage = webImage;
  if (webVideo !== undefined) content.webVideo = webVideo;

  return content;
}

function parseIsoDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms);
}

/**
 * Parses one entry from `GET /v1/inapp/popups`.
 */
export function parseInAppPopup(json: unknown): InAppPopup | null {
  if (!isRecord(json)) return null;
  const kind = json.kind;
  if (kind !== undefined && kind !== null && kind !== 'popup') {
    return null;
  }
  const id = asString(json.id);
  const trackingId = asString(json.trackingId);
  if (!id || !trackingId) {
    return null;
  }
  const content = parsePopupContent(json.content);
  if (!content) {
    return null;
  }
  const campaignId = asString(json.campaignId);
  const createdAt = parseIsoDate(json.createdAt) ?? new Date(0);
  const expiresAt = parseIsoDate(json.expiresAt);

  const popup: InAppPopup = {
    id,
    trackingId,
    createdAt,
    content
  };
  if (campaignId !== undefined) popup.campaignId = campaignId;
  if (expiresAt !== undefined) popup.expiresAt = expiresAt;
  return popup;
}

/**
 * Parses a `GET /v1/inapp/popups` response body according to `fetch-response-cases.json`.
 */
export function parseFetchResponse(json: unknown): PopupFetchResult {
  if (!isRecord(json)) {
    return { popups: [], nextCheckAfterSec: null };
  }
  const rawPopups = Array.isArray(json.popups) ? json.popups : [];
  const popups: InAppPopup[] = [];
  for (const item of rawPopups) {
    const parsed = parseInAppPopup(item);
    if (parsed) {
      popups.push(parsed);
    }
  }
  const rawNext = asFiniteNumber(json.nextCheckAfterSec);
  const nextCheckAfterSec = rawNext !== undefined ? Math.round(rawNext) : null;
  return { popups, nextCheckAfterSec };
}

type WebLayoutInput = Pick<
  PopupContent,
  'layout' | 'webLayout' | 'webImage' | 'webVideo' | 'webSize' | 'webContentLevel'
>;

/**
 * True when the Web tab in the editor configured modal-style fields on a mobile image-only row.
 * Used when `webLayout` is omitted from persisted JSON but Web media/size/placement are present.
 */
export function hasWebModalConfiguration(content: WebLayoutInput): boolean {
  if (content.webLayout === 'modal') return true;
  if (content.webLayout === 'imageOnly') return false;
  return Boolean(
    content.webImage?.url ||
      content.webVideo?.url ||
      content.webSize ||
      content.webContentLevel !== undefined
  );
}

/**
 * Layout rendered on Web — mirrors `optikpi_app_next` `resolveWebLayout`.
 */
export function resolveWebLayout(content: WebLayoutInput): 'modal' | 'imageOnly' {
  if (content.webLayout === 'modal') {
    return 'modal';
  }
  if (content.layout !== 'imageOnly' && content.webLayout === 'imageOnly') {
    return 'modal';
  }
  if (content.webLayout === 'imageOnly') {
    return 'imageOnly';
  }
  if (content.layout === 'imageOnly') {
    return hasWebModalConfiguration(content) ? 'modal' : 'imageOnly';
  }
  return 'modal';
}

/**
 * Effective Web size (modal or image-only): `webSize ?? size`, no IAB on Web (default `md`).
 */
export function resolveWebSize(
  content: Pick<PopupContent, 'webSize' | 'size' | 'layout' | 'webLayout'>
): WebModalSize {
  const layout = resolveWebLayout(content);
  const allowed = layout === 'imageOnly' ? WEB_IMAGE_ONLY_SIZES : WEB_MODAL_SIZES;
  if (content.webSize === 'iab_300x250' || content.webSize === 'iab_320x50') {
    return 'md';
  }
  const webSize = content.webSize;
  if (webSize && allowed.includes(webSize as WebModalSize)) {
    return webSize as WebModalSize;
  }
  if (content.size === 'iab_300x250' || content.size === 'iab_320x50') {
    return 'md';
  }
  if (allowed.includes(content.size as WebModalSize)) {
    return content.size as WebModalSize;
  }
  return 'md';
}

/**
 * Web content placement: `1` = top, `2` = center, `3` = bottom (default).
 */
export function resolveWebContentLevel(
  content: Pick<PopupContent, 'webContentLevel'>
): WebContentLevel {
  if (content.webContentLevel === 1 || content.webContentLevel === 2) {
    return content.webContentLevel;
  }
  return 3;
}

/** Effective still image on Web (`webImage` override, tap actions stay on `image`). */
export function resolveWebDeliverableImage(
  content: Pick<PopupContent, 'webImage' | 'image'>
): PopupImage | undefined {
  if (content.webImage?.url) {
    return {
      url: content.webImage.url,
      alt: content.webImage.alt ?? content.image?.alt ?? '',
      tapAction: content.image?.tapAction,
      webTapAction: content.image?.webTapAction
    };
  }
  return content.image;
}

/**
 * Effective still image on Web: `webImage ?? image` (Web card fields only).
 */
export function resolveWebImage(
  content: Pick<PopupContent, 'webImage' | 'image'>
): PopupWebImage | undefined {
  const deliverable = resolveWebDeliverableImage(content);
  if (!deliverable?.url) {
    return undefined;
  }
  return deliverable.alt !== undefined
    ? { url: deliverable.url, alt: deliverable.alt }
    : { url: deliverable.url };
}

type WebDeliverableVideoInput = Pick<
  PopupContent,
  'webVideo' | 'video' | 'webVideoDisabled' | 'layout' | 'size'
>;

/** Effective looping video on Web (`webVideo` override, unless Web video is explicitly disabled). */
export function resolveWebDeliverableVideo(content: WebDeliverableVideoInput): PopupVideo | undefined {
  if (content.webVideoDisabled) {
    return content.webVideo?.url ? content.webVideo : undefined;
  }
  const mobileFallback = isMobileIabFixedSizeModal(content as PopupContent)
    ? undefined
    : content.video;
  return content.webVideo ?? mobileFallback;
}

/** Effective looping video on Web (`webVideo` override). */
export function resolveWebVideo(content: WebDeliverableVideoInput): PopupVideo | undefined {
  return resolveWebDeliverableVideo(content);
}

/**
 * Resolves a button's effective Web action:
 * - Uses `webAction` when present (`url` with non-blank value, or `dismiss`).
 * - Falls back to `action` if `action.type === 'url'` (with non-blank value), opened in a new tab.
 * - If `action.type === 'custom'` with non-empty `customData`, returns `{ type: 'custom', customData }`
 *   so `onAction` can be invoked (otherwise closes).
 * - Never executes a mobile `deeplink` on Web (falls back to `dismiss`).
 */
export function resolveWebButtonAction(button: PopupButton): ResolvedWebAction {
  if (button.webAction) {
    if (button.webAction.type === 'url') {
      const url = button.webAction.value?.trim();
      if (url) {
        return {
          type: 'url',
          value: url,
          openInNewTab: button.webAction.openInNewTab === true
        };
      }
    }
    return { type: 'dismiss' };
  }

  if (button.action.type === 'url') {
    const url = button.action.value?.trim();
    if (url) {
      return {
        type: 'url',
        value: url,
        openInNewTab: true
      };
    }
    return { type: 'dismiss' };
  }

  if (button.action.type === 'custom' && button.action.customData?.length) {
    const customData: Record<string, string> = {};
    for (const entry of button.action.customData) {
      customData[entry.key] = entry.value;
    }
    return { type: 'custom', customData };
  }

  return { type: 'dismiss' };
}

/**
 * Resolves image tap action on Web (`image.webTapAction`, `url` only).
 */
export function resolveWebImageTapAction(
  content: Pick<PopupContent, 'webImage' | 'image'>
): { type: 'url'; value: string; openInNewTab: boolean } | null {
  const tap = resolveWebDeliverableImage(content)?.webTapAction;
  if (!tap || tap.type !== 'url') return null;
  const value = tap.value.trim();
  if (!value) return null;
  return {
    type: 'url',
    value,
    openInNewTab: tap.openInNewTab === true
  };
}

export type PopupPreviewChannel = 'mobile' | 'web';

export function explicitFullscreenBackground(
  content: PopupContent,
  channel: PopupPreviewChannel = 'mobile'
): PopupFullscreenBackground | undefined {
  return channel === 'web'
    ? (content.webFullscreenBackground ?? content.fullscreenBackground)
    : content.fullscreenBackground;
}

function explicitBackgroundTypeForChannel(
  content: PopupContent,
  channel: PopupPreviewChannel
): PopupFullscreenBackground | undefined {
  return channel === 'web' ? content.webFullscreenBackground : content.fullscreenBackground;
}

/** True when title, body and buttons render for a channel (default on). */
export function resolveShowTextAndButtons(
  content: Pick<PopupContent, 'contentTextRequired' | 'showTextAndButtons' | 'webShowTextAndButtons'>,
  channel: PopupPreviewChannel
): boolean {
  if (channel === 'web') {
    if (content.webShowTextAndButtons !== undefined) {
      return content.webShowTextAndButtons;
    }
    if (content.contentTextRequired === false) {
      return false;
    }
    return true;
  }
  if (content.showTextAndButtons !== undefined) {
    return content.showTextAndButtons;
  }
  if (content.contentTextRequired === false) {
    return false;
  }
  return true;
}

/** Resolves full-bleed background type for a preview/delivery channel. */
export function resolveFullscreenBackground(
  content: PopupContent,
  channel: PopupPreviewChannel = 'mobile'
): PopupFullscreenBackground {
  if (channel === 'web' && content.webFullscreenBackground) {
    return content.webFullscreenBackground;
  }
  if (channel === 'mobile' && content.fullscreenBackground) {
    return content.fullscreenBackground;
  }
  const hasImage =
    channel === 'web'
      ? Boolean(content.webImage?.url || content.image?.url)
      : Boolean(content.image?.url);
  const hasVideo =
    channel === 'web'
      ? Boolean(content.webVideo?.url || resolveWebDeliverableVideo(content)?.url)
      : Boolean(content.video?.url);
  if (hasImage) {
    return 'image';
  }
  if (hasVideo) {
    return 'video';
  }
  return 'color';
}

export function resolveChannelBackgroundVideo(
  content: PopupContent,
  channel: PopupPreviewChannel
): PopupVideo | undefined {
  if (channel === 'web') {
    if (content.webFullscreenBackground === 'video') {
      return content.webVideo?.url ? content.webVideo : undefined;
    }
    if (content.webVideo?.url) {
      return content.webVideo;
    }
    const inherited = resolveWebDeliverableVideo(content);
    return inherited?.url ? inherited : undefined;
  }
  return content.video?.url ? content.video : undefined;
}

function resolveVideoFullBleedCoverMedia(
  content: PopupContent,
  channel: PopupPreviewChannel,
  video: PopupVideo
): { image?: PopupImage; video?: PopupVideo } {
  const stillFallback =
    channel === 'web'
      ? resolveWebDeliverableImage(content)
      : content.image?.url
        ? content.image
        : undefined;
  return {
    video,
    image: stillFallback
  };
}

function usesLegacyImageModeFullBleedVideo(
  content: PopupContent,
  channel: PopupPreviewChannel
): boolean {
  const explicitType = explicitBackgroundTypeForChannel(content, channel);
  if (explicitType === 'video' || explicitType === 'color') {
    return false;
  }
  const backgroundVideo = resolveChannelBackgroundVideo(content, channel);
  if (!backgroundVideo?.url) {
    return false;
  }
  if (explicitType === 'image') {
    return true;
  }
  return resolveFullscreenBackground(content, channel) === 'image';
}

function channelHasDeliverableBackgroundAsset(
  content: PopupContent,
  channel: PopupPreviewChannel,
  type: PopupFullscreenBackground
): boolean {
  if (type === 'color') {
    return false;
  }
  if (type === 'video') {
    return Boolean(resolveChannelBackgroundVideo(content, channel)?.url);
  }
  if (channel === 'web') {
    if (content.webImage?.url || content.image?.url) {
      return true;
    }
    return usesLegacyImageModeFullBleedVideo(content, channel);
  }
  if (content.image?.url) {
    return true;
  }
  return usesLegacyImageModeFullBleedVideo(content, channel);
}

/** Image and video for full-bleed cover renderers on Web or mobile. */
export function resolveChannelFullBleedCoverMedia(
  content: PopupContent,
  channel: PopupPreviewChannel
): { image?: PopupImage; video?: PopupVideo } {
  const backgroundType = resolveFullscreenBackground(content, channel);
  if (backgroundType === 'color') {
    return {};
  }
  if (backgroundType === 'image') {
    const legacyVideo = usesLegacyImageModeFullBleedVideo(content, channel)
      ? resolveChannelBackgroundVideo(content, channel)
      : undefined;
    if (legacyVideo?.url) {
      return resolveVideoFullBleedCoverMedia(content, channel, legacyVideo);
    }
    const image =
      channel === 'web'
        ? resolveWebDeliverableImage(content)
        : content.image?.url
          ? content.image
          : undefined;
    return { image, video: undefined };
  }
  const video = resolveChannelBackgroundVideo(content, channel);
  if (!video?.url) {
    return {};
  }
  return resolveVideoFullBleedCoverMedia(content, channel, video);
}

function toWebImage(image: PopupImage | undefined): PopupWebImage | undefined {
  if (!image?.url) {
    return undefined;
  }
  return image.alt !== undefined ? { url: image.url, alt: image.alt } : { url: image.url };
}

function resolveWebPopupImageTapAction(
  content: PopupContent,
  layout: 'modal' | 'imageOnly',
  showMedia: boolean
): { type: 'url'; value: string; openInNewTab: boolean } | null {
  if (layout === 'imageOnly') {
    return resolveWebImageTapAction(content);
  }
  if (!resolveShowTextAndButtons(content, 'web') && showMedia) {
    return resolveWebImageTapAction(content);
  }
  return null;
}

/** True when mobile modal at the 300×250 IAB slot always uses in-card media, never full background. */
export function isMobileIabFixedSizeModal(content: PopupContent): boolean {
  return content.layout === 'modal' && content.size === 'iab_300x250';
}

function resolveExplicitMediaPlacement(
  placement: PopupMediaPlacement | undefined
): PopupMediaPlacement | undefined {
  if (placement === 'background' || placement === 'modal') {
    return placement;
  }
  return undefined;
}

/** Infers placement for rows saved before `mediaPlacement` / `webMediaPlacement` existed. */
function inferLegacySharedMediaPlacement(content: PopupContent): PopupMediaPlacement {
  if (content.layout === 'modal') {
    if (
      content.fullscreenBackground === 'image' ||
      content.fullscreenBackground === 'video' ||
      content.fullscreenBackground === 'color'
    ) {
      return 'background';
    }
    return 'modal';
  }
  if (
    content.layout === 'fullscreen' &&
    content.fullscreenBackground == null &&
    content.overlay == null
  ) {
    return 'modal';
  }
  return 'background';
}

/** Infers Web placement when `webMediaPlacement` was never set (pre–Web-tab creatives). */
function inferLegacyWebMediaPlacement(content: PopupContent): PopupMediaPlacement {
  if (content.webMediaPlacement === 'background' || content.mediaPlacement === 'background') {
    return 'background';
  }
  const webLayout = resolveWebLayout(content);
  const explicitWebBackground = explicitFullscreenBackground(content, 'web');
  if (content.layout === 'fullscreen' && webLayout === 'modal') {
    if (explicitWebBackground === 'color') {
      return 'modal';
    }
    if (
      content.webOverlay != null ||
      content.overlay != null ||
      explicitWebBackground === 'image' ||
      explicitWebBackground === 'video'
    ) {
      return 'background';
    }
    return 'modal';
  }
  if (explicitWebBackground === 'image' || explicitWebBackground === 'video') {
    return 'background';
  }
  if (content.layout === 'modal' && webLayout === 'modal') {
    return 'modal';
  }
  if (
    content.webOverlay == null &&
    content.overlay == null &&
    content.fullscreenBackground == null &&
    content.webFullscreenBackground == null
  ) {
    return 'modal';
  }
  return 'background';
}

/**
 * Resolves whether image/video fills the popup or stays in the card band.
 * Older rows with no placement keep card placement when they also have no background fields.
 */
export function resolveMediaPlacement(
  content: PopupContent,
  channel: PopupPreviewChannel = 'mobile'
): PopupMediaPlacement {
  if (channel === 'mobile' && isMobileIabFixedSizeModal(content)) {
    return 'modal';
  }
  if (channel === 'web') {
    const webExplicit = resolveExplicitMediaPlacement(content.webMediaPlacement);
    if (webExplicit) {
      return webExplicit;
    }
    const sharedExplicit = resolveExplicitMediaPlacement(content.mediaPlacement);
    if (sharedExplicit) {
      return sharedExplicit;
    }
    return inferLegacyWebMediaPlacement(content);
  }
  const mobileExplicit = resolveExplicitMediaPlacement(content.mediaPlacement);
  if (mobileExplicit) {
    return mobileExplicit;
  }
  return inferLegacySharedMediaPlacement(content);
}

/** True when a stale color-only fullscreen flag should block the stacked media band on Web. */
function legacyStackedBlockedByColorOnlyFlag(
  content: PopupContent,
  channel: PopupPreviewChannel
): boolean {
  const colorOnlyFlag =
    channel === 'web'
      ? content.webFullscreenBackground === 'color' || content.fullscreenBackground === 'color'
      : content.fullscreenBackground === 'color';
  if (!colorOnlyFlag) {
    return false;
  }
  if (channel === 'web') {
    return content.webMediaPlacement !== 'modal' && content.mediaPlacement !== 'modal';
  }
  return content.mediaPlacement !== 'modal';
}

/** True when media sits in a card band above copy for the given layout (Web uses `modal` for checks). */
export function usesLegacyStackedPopupForLayout(
  content: PopupContent,
  layout: PopupLayout,
  channel: PopupPreviewChannel = 'mobile'
): boolean {
  return (
    (layout === 'fullscreen' || layout === 'modal') &&
    resolveMediaPlacement(content, channel) === 'modal'
  );
}

/** True when full-bleed placement has mobile or Web background media attached. */
export function hasFullBleedBackgroundMedia(content: PopupContent): boolean {
  if (content.image?.url || content.video?.url) {
    return true;
  }
  if (content.webImage?.url) {
    return true;
  }
  if (content.webVideo?.url) {
    return true;
  }
  const webVideo = resolveWebVideo(content);
  return Boolean(webVideo?.url);
}

/**
 * True when preview actually paints full-bleed media behind copy (matches PopupRenderer).
 * Honors `fullscreenBackground: 'color'` so retained attachments stay stored but hidden.
 */
export function usesDisplayedFullBleedBackgroundMedia(
  content: PopupContent,
  channel: PopupPreviewChannel = 'web'
): boolean {
  const layoutForStackedMediaCheck = channel === 'web' ? 'modal' : content.layout;
  if (usesLegacyStackedPopupForLayout(content, layoutForStackedMediaCheck, channel)) {
    return false;
  }
  if (resolveMediaPlacement(content, channel) !== 'background') {
    return false;
  }
  const backgroundType = resolveFullscreenBackground(content, channel);
  if (backgroundType === 'color') {
    return false;
  }
  if (content.layout === 'fullscreen' && channel === 'mobile') {
    return channelHasDeliverableBackgroundAsset(content, channel, backgroundType);
  }
  const hasExplicitBackgroundType =
    channel === 'web'
      ? content.webFullscreenBackground != null
      : content.fullscreenBackground != null;
  if (hasExplicitBackgroundType) {
    return channelHasDeliverableBackgroundAsset(content, channel, backgroundType);
  }
  const hasMedia =
    channel === 'web'
      ? hasFullBleedBackgroundMedia(content)
      : Boolean(content.image?.url || content.video?.url);
  return hasMedia;
}

/**
 * Resolves the media overlay style. Prefers structured overlay fields (`mode`, `color`, `endColor`,
 * `angle`); uses `overlay.css` only when structured fields are missing.
 */
export function resolveWebOverlay(
  overlay: PopupOverlay | undefined,
  themeOverlayOpacity: number
): ResolvedWebOverlay | null {
  if (!overlay) return null;

  let background: string | null = null;
  if (overlay.mode === 'gradient' && overlay.color) {
    const angle = overlay.angle ?? 180;
    const endColor = overlay.endColor ?? 'transparent';
    background = `linear-gradient(${angle}deg, ${overlay.color}, ${endColor})`;
  } else if (overlay.mode === 'solid' && overlay.color) {
    background = overlay.color;
  } else if (overlay.css) {
    background = overlay.css;
  }

  if (!background) return null;
  return {
    background,
    opacity: overlay.opacity ?? themeOverlayOpacity
  };
}

/**
 * Resolves a parsed `PopupContent` into the Web modal representation ready for rendering.
 */
export function resolveWebPopup(content: PopupContent): ResolvedWebPopup {
  const layout = resolveWebLayout(content);
  const size = resolveWebSize(content);
  const deliverableStill = resolveWebImage(content);
  const deliverableVideo = resolveWebVideo(content);
  const showTextAndButtons = resolveShowTextAndButtons(content, 'web');
  const webOverlay = content.webOverlay ?? content.overlay;

  if (layout === 'imageOnly') {
    const imageTapAction = resolveWebImageTapAction(content);
    return {
      layout: 'imageOnly',
      size,
      contentLevel: 2,
      image: deliverableStill,
      video: deliverableVideo,
      showMedia: Boolean(deliverableStill?.url || deliverableVideo?.url),
      legacyStacked: false,
      overlay: null,
      buttons: [],
      imageTapAction,
      close: content.close,
      theme: content.theme
    };
  }

  const legacyStacked =
    usesLegacyStackedPopupForLayout(content, 'modal', 'web') &&
    !legacyStackedBlockedByColorOnlyFlag(content, 'web');
  const showMedia = usesDisplayedFullBleedBackgroundMedia(content, 'web');
  const cover = resolveChannelFullBleedCoverMedia(content, 'web');
  const hasLegacyBandMedia = Boolean(deliverableStill?.url || deliverableVideo?.url);
  const resolvedContentLevel =
    legacyStacked && hasLegacyBandMedia ? 3 : resolveWebContentLevel(content);

  const buttons = (showTextAndButtons ? content.buttons : [])
    .slice(0, 2)
    .map((button) => ({
      label: button.label,
      style: button.style,
      action: resolveWebButtonAction(button),
      sourceIndex: button.sourceIndex
    }));

  return {
    layout: 'modal',
    size,
    contentLevel: resolvedContentLevel,
    title: showTextAndButtons ? content.title : undefined,
    body: showTextAndButtons ? content.body : undefined,
    image: showMedia ? toWebImage(cover.image) : deliverableStill,
    video: showMedia ? cover.video : deliverableVideo,
    showMedia,
    legacyStacked,
    overlay: resolveWebOverlay(webOverlay, content.theme.overlayOpacity),
    buttons,
    imageTapAction: resolveWebPopupImageTapAction(content, layout, showMedia),
    close: content.close,
    theme: content.theme,
    autoDismissSec: content.autoDismissSec
  };
}
