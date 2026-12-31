export type PopupLayout =
  | 'modal'
  | 'fullscreen'
  | 'bottomSheet'
  | 'banner'
  | 'toast'
  | 'imageOnly';

export type PopupSize = 'sm' | 'md' | 'lg' | 'iab_300x250' | 'iab_320x50';

export type WebModalSize = 'sm' | 'md' | 'lg';

export type PopupPosition = 'top' | 'bottom' | 'center' | 'topRight' | 'bottomRight';

export type PopupFullscreenBackground = 'image' | 'video' | 'color';

/** Whether attached media fills the card (`background`) or sits in the top band (`modal`). */
export type PopupMediaPlacement = 'background' | 'modal';

export type PopupContentLevel = 1 | 2 | 3 | 4;

/** Web modal content placement: 1 = Top, 2 = Center, 3 = Bottom. */
export type WebContentLevel = 1 | 2 | 3;

export const WEB_POPUP_LAYOUTS: readonly ['modal', 'imageOnly'] = ['modal', 'imageOnly'];

export const WEB_MODAL_SIZES: readonly WebModalSize[] = ['sm', 'md', 'lg'];

export const WEB_IMAGE_ONLY_SIZES: readonly WebModalSize[] = ['sm', 'md', 'lg'];

/**
 * Web modal card pixels — keep in sync with `optikpi_app_next` `WEB_SDK_MODAL_*` and `renderer.ts`.
 */
export const WEB_SDK_MODAL_WIDTH_PX: Record<WebModalSize, number> = {
  sm: 400,
  md: 560,
  lg: 720
};

export const WEB_SDK_MODAL_MIN_HEIGHT_PX: Record<WebModalSize, number> = {
  sm: 250,
  md: 390,
  lg: 500
};

/** Web image-only creatives use vertical placement on md/lg only (sm stays centred). */
export function supportsWebImageOnlyContentPosition(size: WebModalSize): boolean {
  return size === 'md' || size === 'lg';
}

export type PopupCustomDataEntry = {
  key: string;
  value: string;
};

export type PopupAction = {
  type: 'deeplink' | 'url' | 'dismiss' | 'custom';
  value?: string;
  customData?: PopupCustomDataEntry[];
};

export type PopupWebAction = {
  type: 'url' | 'dismiss';
  value?: string;
  openInNewTab?: boolean;
};

export type PopupWebTapAction = {
  type: 'url';
  value: string;
  openInNewTab?: boolean;
};

export type PopupButtonStyle = 'primary' | 'secondary';

export type PopupButton = {
  label: string;
  style: PopupButtonStyle;
  action: PopupAction;
  /**
   * Index in the delivered `content.buttons` array. Invalid actions are dropped before
   * render, so the rendered list can compact; click events must report this index
   * (API.md: `buttonIndex` indexes the delivered array).
   */
  sourceIndex: number;
  webAction?: PopupWebAction;
};

export type PopupImage = {
  url: string;
  alt?: string;
  tapAction?: PopupAction;
  webTapAction?: PopupWebTapAction;
};

export type PopupWebImage = {
  url: string;
  alt?: string;
};

export type PopupVideo = {
  url: string;
  posterUrl?: string;
  loop: boolean;
  muted: true;
};

export type PopupOverlay = {
  mode?: 'solid' | 'gradient';
  color?: string;
  endColor?: string;
  angle?: number;
  css?: string;
  opacity?: number;
};

export type PopupClosePosition = 'topRight' | 'topLeft';

export type PopupClose = {
  show: boolean;
  position: PopupClosePosition;
  tapOutsideToClose: boolean;
};

export type PopupTheme = {
  background: string;
  text: string;
  primary: string;
  overlayOpacity: number;
  radius: number;
};

export type PopupDelivery = {
  availableFor: {
    value: number;
    unit: 'minutes' | 'hours' | 'days';
  };
  customEndsAt?: string;
  timeZone?: string;
};

export type PopupContent = {
  version: 1;
  layout: PopupLayout;
  size: PopupSize;
  position?: PopupPosition;
  image?: PopupImage;
  video?: PopupVideo;
  title?: string;
  body?: string;
  buttons: PopupButton[];
  close: PopupClose;
  theme: PopupTheme;
  autoDismissSec?: number;
  mergeTags?: string[];
  delivery?: PopupDelivery;
  /** Android / iOS: full-bleed vs in-card media band. */
  mediaPlacement?: PopupMediaPlacement;
  /** Web SDK: same choices as `mediaPlacement`, independent of mobile. */
  webMediaPlacement?: PopupMediaPlacement;
  fullscreenBackground?: PopupFullscreenBackground;
  webFullscreenBackground?: PopupFullscreenBackground;
  overlay?: PopupOverlay;
  webOverlay?: PopupOverlay;
  showTextAndButtons?: boolean;
  webShowTextAndButtons?: boolean;
  contentTextRequired?: boolean;
  contentLevel?: PopupContentLevel;
  webLayout?: 'modal' | 'imageOnly';
  webSize?: PopupSize;
  webContentLevel?: WebContentLevel;
  webImage?: PopupWebImage;
  webVideo?: PopupVideo;
  /** When true, Web delivery uses no inherited mobile `video` unless `webVideo` is set. */
  webVideoDisabled?: boolean;
};

export type InAppPopup = {
  id: string;
  trackingId: string;
  campaignId?: string;
  createdAt: Date;
  expiresAt?: Date;
  content: PopupContent;
};

export type PopupFetchResult = {
  popups: InAppPopup[];
  nextCheckAfterSec: number | null;
};

export type PopupEventType = 'impression' | 'click' | 'dismiss';

export type PopupEvent = {
  trackingId: string;
  type: PopupEventType;
  at: string;
  buttonIndex?: number;
};

export type PlayerTokenClaims = {
  playerId: string;
  workspaceId: string;
};

export type RequestContext = {
  apiKey: string;
  playerToken: string;
  baseUrl: string;
  workspaceId: string;
  playerId: string;
};

export type ResolvedWebAction =
  | { type: 'url'; value: string; openInNewTab: boolean }
  | { type: 'custom'; customData: Record<string, string> }
  | { type: 'dismiss' };

export type ResolvedWebOverlay = {
  background: string;
  opacity: number;
};

export type ResolvedWebPopup = {
  layout: 'modal' | 'imageOnly';
  size: WebModalSize;
  contentLevel: WebContentLevel;
  title?: string;
  body?: string;
  image?: PopupWebImage;
  video?: PopupVideo;
  showMedia: boolean;
  /** In-card media band above themed copy (legacy modal / old rows without full-bleed fields). */
  legacyStacked: boolean;
  overlay: ResolvedWebOverlay | null;
  buttons: Array<{
    label: string;
    style: PopupButtonStyle;
    action: ResolvedWebAction;
    sourceIndex: number;
  }>;
  imageTapAction: { type: 'url'; value: string; openInNewTab: boolean } | null;
  close: PopupClose;
  theme: PopupTheme;
  autoDismissSec?: number;
};

export type OptikpiActionEvent = {
  customData: Record<string, string>;
};

export type OptikpiInitOptions = {
  apiKey: string;
  playerToken: string;
  baseUrl: string;
  onAction?: (event: OptikpiActionEvent) => void;
  debug?: boolean;
  fetch?: typeof globalThis.fetch;
};
