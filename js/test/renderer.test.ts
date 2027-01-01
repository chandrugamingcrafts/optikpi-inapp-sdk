import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsePopupContent, resolveWebPopup } from '../src/parser';
import { renderImageOnlyPopup, renderModalPopup, renderWebPopup } from '../src/renderer';
import { OptikpiInAppController } from '../src/sdk';
import type { StorageAdapter } from '../src/storage';
import sampleFullscreenGif from './fixtures/sample-fullscreen-gif.json';
import sampleLegacyStackedModal from './fixtures/sample-legacy-stacked-modal.json';
import sampleModalVideo from './fixtures/sample-modal-video.json';
import gamingWeekendWebModal from './fixtures/gaming-weekend-imageOnly-web-modal.json';

/** Marks popup 2.0 full-bleed Web modal (not legacy stacked band). */
function fullBleedWebModalFields() {
  return {
    mediaPlacement: 'background' as const,
    overlay: { mode: 'solid' as const, color: '#000000', opacity: 0.45 }
  };
}

function queryModalRoot(shadowRoot: ShadowRoot): HTMLElement | null {
  return shadowRoot.querySelector<HTMLElement>(
    '[data-testid="optikpi-modal"], [data-testid="optikpi-legacy-modal"]'
  );
}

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

describe('Modal renderer (Shadow DOM)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders legacy stacked modal with band media and no full-bleed overlay', () => {
    const resolved = resolveWebPopup(parsePopupContent(sampleLegacyStackedModal)!);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-legacy-modal"]')).not.toBeNull();
    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-legacy-band"]')).not.toBeNull();
    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-overlay"]')).toBeNull();

    const title = handle.shadowRoot.querySelector('[data-testid="optikpi-title"]');
    expect(title?.textContent).toBe('Welcome offer');

    handle.destroy();
  });

  it('keeps modal minimum height for text-only legacy-stacked cards', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Short title',
      body: 'No media band',
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      }
    })!;
    const resolved = resolveWebPopup(content);
    expect(resolved.legacyStacked).toBe(true);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });
    const modal = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-legacy-modal"]');
    expect(modal?.classList.contains('optikpi-modal--legacy-stacked-band')).toBe(false);
    expect(modal?.style.getPropertyValue('--optikpi-modal-target-min')).toBe('390px');
    handle.destroy();
  });

  it('constrains legacy stacked media band height on short viewports', () => {
    const resolved = resolveWebPopup(parsePopupContent(sampleLegacyStackedModal)!);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });
    const sheet = handle.shadowRoot.querySelector('style')?.textContent ?? '';
    expect(sheet).toContain('.optikpi-modal--legacy-stacked-band');
    expect(sheet).toContain('overflow-y: auto');
    expect(sheet).toContain('calc(100vh - 32px - 140px)');
    expect(sheet).toContain('flex-shrink: 1');
    handle.destroy();
  });

  it('renders Sample 1 with muted/loop/playsInline video and falls back to img on video error', () => {
    const content = parsePopupContent(sampleModalVideo)!;
    const resolved = resolveWebPopup(content);
    const onButtonClick = vi.fn();
    const onDismiss = vi.fn();

    const handle = renderModalPopup(resolved, {
      onButtonClick,
      onImageTap: vi.fn(),
      onDismiss
    });

    const video = handle.shadowRoot.querySelector<HTMLVideoElement>('[data-testid="optikpi-video"]');
    expect(video).not.toBeNull();
    expect(video!.src).toBe(sampleModalVideo.video.url);
    const backingBeforeError = handle.shadowRoot.querySelector<HTMLImageElement>(
      '[data-testid="optikpi-image"]'
    );
    expect(backingBeforeError).not.toBeNull();
    expect(backingBeforeError!.src).toBe(sampleModalVideo.image.url);
    expect(video!.poster).toBe(sampleModalVideo.image.url);
    expect(handle.shadowRoot.querySelector('.optikpi-video-poster')).not.toBeNull();
    expect(video!.preload).toBe('auto');
    expect(video!.muted).toBe(true);
    expect(video!.loop).toBe(true);
    expect(video!.playsInline).toBe(true);
    expect(video!.autoplay).toBe(true);

    // Simulate video playback/load error -> falls back to still image
    video!.dispatchEvent(new Event('error'));

    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-video"]')).toBeNull();
    const fallbackImg = handle.shadowRoot.querySelector<HTMLImageElement>(
      '[data-testid="optikpi-image"]'
    );
    expect(fallbackImg).not.toBeNull();
    expect(fallbackImg!.tagName).toBe('IMG');
    expect(fallbackImg!.src).toBe(sampleModalVideo.image.url);
    expect(fallbackImg!.alt).toBe('lib-test');

    handle.destroy();
  });

  it('renders Sample 2 (fullscreen + GIF) as a modal and opens URLs with correct target', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const sdk = new OptikpiInAppController({ storage: createMemoryStorage() });

    const handle = sdk.showTest(sampleFullscreenGif)!;
    expect(handle).not.toBeNull();

    const modal = handle.shadowRoot.querySelector('[data-testid="optikpi-modal"]');
    expect(modal).not.toBeNull();
    expect(modal!.getAttribute('role')).toBe('dialog');
    expect(modal!.getAttribute('data-size')).toBe('md');

    const img = handle.shadowRoot.querySelector<HTMLImageElement>('[data-testid="optikpi-image"]');
    expect(img).not.toBeNull();
    expect(img!.src).toBe(sampleFullscreenGif.webImage.url);

    // Button 0 has openInNewTab: true -> target _blank
    const btn0 = handle.shadowRoot.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]');
    expect(btn0?.textContent).toBe('Call to action');
    btn0!.click();

    expect(openSpy).toHaveBeenCalledWith(
      'https://dev.optikpi.com/en/library/card/all?page=1',
      '_blank',
      'noopener,noreferrer'
    );
    expect(document.querySelector('[data-optikpi-inapp-host]')).toBeNull();

    // Show again and click Button 1 (openInNewTab: false -> target _self)
    const handle2 = sdk.showTest(sampleFullscreenGif)!;
    const btn1 = handle2.shadowRoot.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-1"]');
    expect(btn1?.textContent).toBe('Test deposit');
    btn1!.click();

    expect(openSpy).toHaveBeenCalledWith(
      'https://dev.optikpi.com/en/library/card/all?page=1',
      '_self'
    );
    sdk.logout();
  });

  it('dismisses on close button, Escape key, and outside tap (when enabled)', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'sm',
      title: 'Dismiss test',
      close: { show: true, position: 'topLeft', tapOutsideToClose: true },
      webContentLevel: 1,
      buttons: []
    })!;
    const resolved = resolveWebPopup(content);
    const onDismiss = vi.fn();

    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss
    });

    // Content level 1 -> flex-start (top)
    const contentEl = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-content"]');
    expect(contentEl?.style.justifyContent).toBe('flex-start');

    // Close button
    const closeBtn = handle.shadowRoot.querySelector<HTMLButtonElement>('[data-testid="optikpi-close"]');
    expect(closeBtn?.className).toContain('optikpi-close-left');
    closeBtn!.click();
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Backdrop tap
    const backdrop = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-backdrop"]');
    backdrop!.click();
    expect(onDismiss).toHaveBeenCalledTimes(2);

    // Escape key
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(onDismiss).toHaveBeenCalledTimes(3);

    handle.destroy();
  });

  it('wraps long dual CTA labels instead of forcing nowrap overflow', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'sm',
      title: 'Offer',
      buttons: [
        { label: 'Yes', style: 'primary', action: { type: 'dismiss' } },
        {
          label: 'No thanks, remind me after the next promotional cycle ends',
          style: 'secondary',
          action: { type: 'dismiss' }
        }
      ]
    })!;
    const handle = renderModalPopup(resolveWebPopup(content), {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    const buttons = handle.shadowRoot.querySelectorAll<HTMLButtonElement>('.optikpi-button');
    expect(buttons).toHaveLength(2);
    const styles = handle.shadowRoot.querySelector('style')!.textContent ?? '';
    expect(styles).toContain('white-space: normal');
    expect(styles).toContain('flex-wrap: wrap');

    handle.destroy();
  });

  it('places content in the center when webContentLevel is 2', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Centered',
      close: { show: true, position: 'topRight', tapOutsideToClose: false },
      webContentLevel: 2,
      buttons: [],
      ...fullBleedWebModalFields()
    })!;
    const resolved = resolveWebPopup(content);
    expect(resolved.contentLevel).toBe(2);

    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    const contentEl = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-content"]');
    expect(contentEl?.style.justifyContent).toBe('flex-start');
    expect(handle.shadowRoot.querySelector('.optikpi-content-inner--center')).not.toBeNull();
    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-modal"]')?.getAttribute('data-content-level')).toBe(
      '2'
    );

    handle.destroy();
  });

  it('invokes onAction for custom actions and opens URL on image webTapAction', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const onAction = vi.fn();
    const sdk = new OptikpiInAppController({ storage: createMemoryStorage() });

    void sdk.init({
      apiKey: 'k',
      playerToken: 'invalid', // won't fetch, but registers onAction
      baseUrl: 'https://dev.optikpi.com/apigw',
      onAction
    });

    const handle = sdk.showTest({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Custom & Image Tap',
      image: {
        url: 'https://cdn.example/banner.png',
        webTapAction: { type: 'url', value: 'https://promo.example', openInNewTab: true }
      },
      buttons: [
        {
          label: 'VIP',
          style: 'primary',
          action: { type: 'custom', customData: [{ key: 'screen', value: 'vip' }] }
        }
      ]
    })!;

    handle.shadowRoot.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!.click();
    expect(onAction).toHaveBeenCalledWith({ customData: { screen: 'vip' } });

    const handle2 = sdk.showTest({
      version: 1,
      layout: 'modal',
      size: 'md',
      image: {
        url: 'https://cdn.example/banner.png',
        webTapAction: { type: 'url', value: 'https://promo.example', openInNewTab: true }
      },
      buttons: []
    })!;

    handle2.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-image"]')!.click();
    expect(openSpy).not.toHaveBeenCalled();
    sdk.logout();
  });

  it('does not open disallowed URL schemes from webAction or webTapAction', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const sdk = new OptikpiInAppController({ storage: createMemoryStorage() });

    const handle = sdk.showTest({
      version: 1,
      layout: 'modal',
      size: 'md',
      buttons: [
        {
          label: 'Run',
          style: 'primary',
          action: { type: 'url', value: 'https://safe.example' },
          webAction: { type: 'url', value: 'javascript:alert(1)' }
        }
      ]
    })!;

    handle.shadowRoot.querySelector<HTMLButtonElement>('[data-testid="optikpi-button-0"]')!.click();
    expect(openSpy).not.toHaveBeenCalled();

    const handle2 = sdk.showTest({
      version: 1,
      layout: 'modal',
      size: 'md',
      image: {
        url: 'https://cdn.example/banner.png',
        webTapAction: { type: 'url', value: 'javascript:alert(1)' }
      },
      buttons: []
    })!;

    handle2.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-image"]')!.click();
    expect(openSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  it('wraps long title and body and keeps them visible inside a scrollable content region', () => {
    const longTitle =
      'Your headline here with enough words to wrap across multiple lines in a narrow modal';
    const longBody =
      'Join the gaming action this weekend! Explore the latest games, discover exciting challenges and check out special events. Open the lobby to see what is new and experience live action at your own pace.';

    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: longTitle,
      body: longBody,
      webContentLevel: 3,
      buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
    })!;
    const resolved = resolveWebPopup(content);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    const titleEl = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-title"]');
    const bodyEl = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-body"]');
    const contentEl = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-content"]');

    expect(titleEl?.textContent).toBe(longTitle);
    expect(bodyEl?.textContent).toBe(longBody);
    expect(contentEl?.className).toContain('optikpi-content');

    const styleText = handle.shadowRoot.querySelector('style')?.textContent ?? '';
    expect(styleText).toContain('overflow-wrap: break-word');
    expect(styleText).toContain('white-space: pre-wrap');
    expect(styleText).toContain('overflow-y: auto');
    expect(styleText).toContain('min-height: 0');

    const inner = handle.shadowRoot.querySelector('.optikpi-content-inner--bottom');
    expect(inner).not.toBeNull();

    expect(contentEl?.style.justifyContent).toBe('flex-start');

    handle.destroy();
  });

  it('keeps centered level-2 copy start-aligned when content overflows', () => {
    const longBody = 'Line one.\n'.repeat(40);
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Headline',
      body: longBody,
      webContentLevel: 2,
      buttons: [],
      ...fullBleedWebModalFields()
    })!;
    const resolved = resolveWebPopup(content);
    const heightSpy = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(320);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    const contentEl = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-content"]')!;
    expect(contentEl.style.justifyContent).toBe('flex-start');
    expect(handle.shadowRoot.querySelector('.optikpi-content-inner--center')).not.toBeNull();
    expect(contentEl.scrollTop).toBe(0);

    heightSpy.mockRestore();
    handle.destroy();
  });

  it('clamps modal minHeight to the available viewport', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'lg',
      title: 'Tall',
      buttons: [],
      ...fullBleedWebModalFields()
    })!;
    const resolved = resolveWebPopup(content);

    const heightSpy = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(320);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    const modal = queryModalRoot(handle.shadowRoot);
    expect(modal?.style.getPropertyValue('--optikpi-modal-target-min')).toBe('500px');
    const styles = handle.shadowRoot.querySelector('style')!.textContent ?? '';
    expect(styles).toContain('min-height: min(var(--optikpi-modal-target-min');

    heightSpy.mockRestore();
    handle.destroy();
  });

  it('restores theme text colors when a still image fails to load', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Image only',
      body: 'Readable after image error',
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      },
      image: { url: 'https://cdn.example/missing.png', alt: 'gone' },
      buttons: [
        { label: 'Primary', style: 'primary', action: { type: 'dismiss' } },
        { label: 'Secondary', style: 'secondary', action: { type: 'dismiss' } }
      ],
      ...fullBleedWebModalFields()
    })!;
    const resolved = resolveWebPopup(content);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    const modal = queryModalRoot(handle.shadowRoot)!;
    expect(modal.style.color).toBe('rgb(255, 255, 255)');

    const img = handle.shadowRoot.querySelector<HTMLImageElement>('[data-testid="optikpi-image"]')!;
    img.dispatchEvent(new Event('error'));

    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-image"]')).toBeNull();
    expect(modal.style.color).toBe('rgb(16, 24, 40)');
    const secondary = handle.shadowRoot.querySelector<HTMLButtonElement>(
      '[data-testid="optikpi-button-1"]'
    )!;
    expect(secondary.style.color).toBe('rgb(16, 24, 40)');

    handle.destroy();
  });

  it('removes the media overlay when the still image fails to load', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Overlay gone',
      body: 'Readable on light background',
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      },
      mediaPlacement: 'background',
      overlay: { mode: 'solid', color: '#000000', opacity: 1 },
      image: { url: 'https://cdn.example/missing.png', alt: 'gone' },
      buttons: [{ label: 'Primary', style: 'primary', action: { type: 'dismiss' } }]
    })!;
    const resolved = resolveWebPopup(content);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-overlay"]')).not.toBeNull();

    const img = handle.shadowRoot.querySelector<HTMLImageElement>('[data-testid="optikpi-image"]')!;
    img.dispatchEvent(new Event('error'));

    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-overlay"]')).toBeNull();
    const modal = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-modal"]')!;
    expect(modal.style.color).toBe('rgb(16, 24, 40)');

    handle.destroy();
  });

  it('restores theme text colors when video fails with no fallback image', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Video only',
      body: 'Readable after fallback',
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      },
      video: { url: 'https://cdn.example/broken.mp4', loop: true },
      buttons: [
        { label: 'Primary', style: 'primary', action: { type: 'dismiss' } },
        { label: 'Secondary', style: 'secondary', action: { type: 'dismiss' } }
      ],
      ...fullBleedWebModalFields()
    })!;
    const resolved = resolveWebPopup(content);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    const modal = queryModalRoot(handle.shadowRoot)!;
    expect(modal.style.color).toBe('rgb(255, 255, 255)');

    const video = handle.shadowRoot.querySelector<HTMLVideoElement>('[data-testid="optikpi-video"]')!;
    video.dispatchEvent(new Event('error'));

    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-video"]')).toBeNull();
    expect(modal.style.color).toBe('rgb(16, 24, 40)');
    const secondary = handle.shadowRoot.querySelector<HTMLButtonElement>(
      '[data-testid="optikpi-button-1"]'
    )!;
    expect(secondary.style.color).toBe('rgb(16, 24, 40)');

    handle.destroy();
  });

  it('restores theme text when the backing image fails before the video errors', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Both media failed',
      body: 'Readable after both errors',
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      },
      image: { url: 'https://cdn.example/missing.png', alt: 'gone' },
      video: { url: 'https://cdn.example/broken.mp4', loop: true },
      buttons: [
        { label: 'Primary', style: 'primary', action: { type: 'dismiss' } },
        { label: 'Secondary', style: 'secondary', action: { type: 'dismiss' } }
      ],
      ...fullBleedWebModalFields()
    })!;
    const resolved = resolveWebPopup(content);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    const modal = queryModalRoot(handle.shadowRoot)!;
    expect(modal.style.color).toBe('rgb(255, 255, 255)');

    const video = handle.shadowRoot.querySelector<HTMLVideoElement>('[data-testid="optikpi-video"]')!;
    video.dispatchEvent(new Event('error'));

    const img = handle.shadowRoot.querySelector<HTMLImageElement>('[data-testid="optikpi-image"]')!;
    img.dispatchEvent(new Event('error'));

    expect(modal.style.color).toBe('rgb(16, 24, 40)');

    handle.destroy();
  });

  it('keeps the contrast overlay above full-bleed video layers', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Video with overlay',
      body: 'Copy',
      image: { url: 'https://cdn.example/still.png', alt: 'still' },
      video: { url: 'https://cdn.example/promo.mp4', loop: true },
      overlay: { mode: 'solid', color: 'rgba(0,0,0,0.45)', opacity: 1 },
      buttons: [],
      ...fullBleedWebModalFields()
    })!;
    const handle = renderModalPopup(resolveWebPopup(content), {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });
    const modal = queryModalRoot(handle.shadowRoot)!;
    const stack = handle.shadowRoot.querySelector('.optikpi-media-stack');
    const overlay = handle.shadowRoot.querySelector('[data-testid="optikpi-overlay"]');
    expect(stack).not.toBeNull();
    expect(overlay).not.toBeNull();
    const childOrder = [...modal.children];
    expect(childOrder.indexOf(overlay!)).toBeGreaterThan(childOrder.indexOf(stack!));
    handle.destroy();
  });

  it('shows still image under video and as poster when posterUrl is absent, then keeps image on video error', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Video without poster',
      image: { url: 'https://cdn.example/fallback.png', alt: 'Fallback still' },
      video: { url: 'https://cdn.example/promo.mp4', loop: true },
      buttons: []
    })!;
    const resolved = resolveWebPopup(content);

    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    const video = handle.shadowRoot.querySelector<HTMLVideoElement>('[data-testid="optikpi-video"]');
    expect(video).not.toBeNull();
    expect(video!.poster).toBe('https://cdn.example/fallback.png');
    const backingImg = handle.shadowRoot.querySelector<HTMLImageElement>('[data-testid="optikpi-image"]');
    expect(backingImg).not.toBeNull();
    expect(backingImg!.src).toBe('https://cdn.example/fallback.png');

    video!.dispatchEvent(new Event('error'));

    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-video"]')).toBeNull();
    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-image"]')).toBe(backingImg);
    expect(backingImg!.alt).toBe('Fallback still');

    handle.destroy();
  });

  it('omits the media overlay when fullscreenBackground is color', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Color only',
      body: 'Readable text',
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      },
      webFullscreenBackground: 'color',
      webMediaPlacement: 'background',
      overlay: { mode: 'solid', color: '#000000', opacity: 1 },
      image: { url: 'https://cdn.example/unused.png', alt: 'unused' },
      buttons: [{ label: 'Ok', style: 'primary', action: { type: 'dismiss' } }]
    })!;
    const resolved = resolveWebPopup(content);
    expect(resolved.showMedia).toBe(false);

    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-overlay"]')).toBeNull();
    const modal = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-modal"]')!;
    expect(modal.style.color).toBe('rgb(16, 24, 40)');

    handle.destroy();
  });

  it('does not make Web modal hero media tappable when webTapAction is set', () => {
    const onImageTap = vi.fn();
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Modal hero',
      image: {
        url: 'https://cdn.example/hero.png',
        alt: 'Summer offer',
        webTapAction: { type: 'url', value: 'https://example.com/offer', openInNewTab: true }
      },
      fullscreenBackground: 'image',
      buttons: []
    })!;
    const resolved = resolveWebPopup(content);
    expect(resolved.imageTapAction).toBeNull();
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap,
      onDismiss: vi.fn()
    });

    const img = handle.shadowRoot.querySelector<HTMLImageElement>('[data-testid="optikpi-image"]')!;
    expect(img.getAttribute('role')).toBeNull();
    expect(img.tabIndex).toBe(-1);
    img.click();
    expect(onImageTap).not.toHaveBeenCalled();
    handle.destroy();
  });

  it('activates tappable media from the keyboard in image-only layout', () => {
    const onImageTap = vi.fn();
    const content = parsePopupContent({
      version: 1,
      layout: 'imageOnly',
      size: 'md',
      webLayout: 'imageOnly',
      image: {
        url: 'https://cdn.example/hero.png',
        alt: 'Summer offer',
        webTapAction: { type: 'url', value: 'https://example.com/offer', openInNewTab: true }
      },
      buttons: []
    })!;
    const resolved = resolveWebPopup(content);
    const handle = renderImageOnlyPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap,
      onDismiss: vi.fn()
    });

    const img = handle.shadowRoot.querySelector<HTMLImageElement>('[data-testid="optikpi-image"]')!;
    expect(img.getAttribute('role')).toBe('button');
    expect(img.tabIndex).toBe(0);

    img.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onImageTap).toHaveBeenCalledWith({
      type: 'url',
      value: 'https://example.com/offer',
      openInNewTab: true
    });

    handle.destroy();
  });

  it('traps Tab on the dialog when the modal has no focusable descendants', async () => {
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.textContent = 'Behind';
    document.body.appendChild(trigger);
    trigger.focus();

    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'sm',
      title: 'No controls',
      body: 'Copy only',
      close: { show: false, position: 'topRight', tapOutsideToClose: false },
      buttons: [],
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      }
    })!;
    const handle = renderModalPopup(resolveWebPopup(content), {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    await Promise.resolve();
    await Promise.resolve();
    const modal = queryModalRoot(handle.shadowRoot)!;
    modal.tabIndex = -1;
    modal.focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(handle.shadowRoot.activeElement).toBe(modal);
    expect(document.activeElement).not.toBe(trigger);

    handle.destroy();
    trigger.remove();
  });

  it('moves focus into the dialog and restores it on destroy', async () => {
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.textContent = 'Open';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'sm',
      title: 'Focus trap',
      close: { show: true, position: 'topRight', tapOutsideToClose: false },
      buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }]
    })!;
    const resolved = resolveWebPopup(content);
    const handle = renderModalPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    await Promise.resolve();
    const closeBtn = handle.shadowRoot.querySelector<HTMLButtonElement>('[data-testid="optikpi-close"]');
    expect(handle.shadowRoot.activeElement).toBe(closeBtn);

    handle.destroy();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('renders mobile imageOnly + webLayout modal as Web modal (not portrait image-only)', () => {
    const content = parsePopupContent(gamingWeekendWebModal);
    expect(content).not.toBeNull();
    expect(content!.buttons).toHaveLength(1);

    const resolved = resolveWebPopup(content!);
    expect(resolved.layout).toBe('modal');
    expect(resolved.size).toBe('lg');
    expect(resolved.showMedia).toBe(true);
    expect(resolved.title).toContain('Gaming Weekend');
    expect(resolved.video?.url).toContain('Video_1440x1000.mp4');
    expect(resolved.image?.url).toContain('Image_1440x1000.png');
    expect(resolved.image?.url).not.toContain('1080x1350');
    expect(resolved.imageTapAction).toBeNull();

    const handle = renderWebPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });
    const modal = queryModalRoot(handle.shadowRoot);
    expect(modal?.getAttribute('data-layout')).toBeNull();
    expect(modal?.getAttribute('data-size')).toBe('lg');
    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-title"]')?.textContent).toContain(
      'Gaming Weekend'
    );
    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-video"]')).not.toBeNull();
    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-buttons"]')).not.toBeNull();
    expect(handle.shadowRoot.querySelector('.optikpi-media-tappable')).toBeNull();
    expect(handle.shadowRoot.querySelector('[data-layout="imageOnly"]')).toBeNull();

    handle.destroy();
  });

  it('showTest uses Web modal for gaming-weekend sendTest JSON', () => {
    const sdk = new OptikpiInAppController();
    const handle = sdk.showTest(gamingWeekendWebModal);
    expect(handle).not.toBeNull();
    expect(handle!.shadowRoot.querySelector('[data-testid="optikpi-modal"]')).not.toBeNull();
    expect(handle!.shadowRoot.querySelector('[data-testid="optikpi-title"]')).not.toBeNull();
    expect(handle!.shadowRoot.querySelector('[data-testid="optikpi-video"]')).not.toBeNull();
    expect(handle!.shadowRoot.querySelector('[data-layout="imageOnly"]')).toBeNull();
    sdk.logout();
  });

  it('renders image-only layout with close, tappable media, and lg 16:9 aspect', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'imageOnly',
      size: 'lg',
      webLayout: 'imageOnly',
      image: {
        url: 'https://cdn.example/promo.png',
        alt: 'Promo',
        webTapAction: { type: 'url', value: 'https://example.com/promo', openInNewTab: false }
      },
      buttons: [],
      close: { show: true, position: 'topRight', tapOutsideToClose: true }
    })!;
    const resolved = resolveWebPopup(content);
    expect(resolved.layout).toBe('imageOnly');

    const onImageTap = vi.fn();
    const handle = renderWebPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap,
      onDismiss: vi.fn()
    });

    const modal = handle.shadowRoot.querySelector('[data-testid="optikpi-modal"]');
    expect(modal?.getAttribute('data-layout')).toBe('imageOnly');
    expect((modal as HTMLElement).style.aspectRatio).toBe('16 / 9');
    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-close"]')).not.toBeNull();
    expect(handle.shadowRoot.querySelector('[data-testid="optikpi-content"]')).toBeNull();

    const tappable = handle.shadowRoot.querySelector<HTMLElement>('.optikpi-media-tappable');
    expect(tappable).not.toBeNull();
    tappable!.click();
    expect(onImageTap).toHaveBeenCalledWith({
      type: 'url',
      value: 'https://example.com/promo',
      openInNewTab: false
    });

    const backdrop = handle.shadowRoot.querySelector('[data-testid="optikpi-backdrop"]');
    expect(backdrop?.classList.contains('optikpi-backdrop--align-center')).toBe(true);
    expect(backdrop?.classList.contains('optikpi-backdrop--align-end')).toBe(false);

    handle.destroy();
  });

  it('focuses image-only dialog when close and tappable media are absent', async () => {
    const trigger = document.createElement('button');
    trigger.type = 'button';
    document.body.appendChild(trigger);
    trigger.focus();

    const content = parsePopupContent({
      version: 1,
      layout: 'imageOnly',
      size: 'md',
      webLayout: 'imageOnly',
      image: { url: 'https://cdn.example/promo.png', alt: 'Promo' },
      close: { show: false, position: 'topRight', tapOutsideToClose: false },
      buttons: [],
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      }
    })!;
    const handle = renderImageOnlyPopup(resolveWebPopup(content), {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    await Promise.resolve();
    await Promise.resolve();
    const modal = handle.shadowRoot.querySelector<HTMLElement>('[data-testid="optikpi-modal"]')!;
    expect(handle.shadowRoot.activeElement).toBe(modal);
    expect(document.activeElement).not.toBe(trigger);

    handle.destroy();
    trigger.remove();
  });

  it('wraps Tab focus within image-only dialogs', async () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'imageOnly',
      size: 'md',
      webLayout: 'imageOnly',
      image: {
        url: 'https://cdn.example/promo.png',
        alt: 'Promo',
        webTapAction: { type: 'url', value: 'https://example.com/promo', openInNewTab: false }
      },
      buttons: [],
      close: { show: true, position: 'topRight', tapOutsideToClose: false }
    })!;
    const handle = renderWebPopup(resolveWebPopup(content), {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });

    await Promise.resolve();
    const closeBtn = handle.shadowRoot.querySelector<HTMLButtonElement>('[data-testid="optikpi-close"]');
    const tappable = handle.shadowRoot.querySelector<HTMLElement>('.optikpi-media-tappable');
    expect(handle.shadowRoot.activeElement).toBe(closeBtn);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(handle.shadowRoot.activeElement).toBe(tappable);

    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })
    );
    expect(handle.shadowRoot.activeElement).toBe(closeBtn);

    handle.destroy();
  });

  it('centres image-only vertically even when stored webContentLevel is bottom (3)', () => {
    const resolved = resolveWebPopup(
      parsePopupContent({
        version: 1,
        layout: 'imageOnly',
        size: 'lg',
        webLayout: 'imageOnly',
        webContentLevel: 3,
        image: {
          url: 'https://cdn.example/promo.png',
          webTapAction: { type: 'url', value: 'https://example.com' }
        },
        buttons: [],
        close: { show: true, position: 'topRight', tapOutsideToClose: true }
      })!
    );
    expect(resolved.contentLevel).toBe(2);
    const handle = renderImageOnlyPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });
    const backdrop = handle.shadowRoot.querySelector('[data-testid="optikpi-backdrop"]');
    expect(backdrop?.classList.contains('optikpi-backdrop--align-center')).toBe(true);
    handle.destroy();
  });

  it('renderImageOnlyPopup uses 4:5 aspect for medium', () => {
    const resolved = resolveWebPopup(
      parsePopupContent({
        version: 1,
        layout: 'imageOnly',
        size: 'md',
        image: { url: 'gradient:#111,#222', webTapAction: { type: 'url', value: 'https://a.test' } },
        buttons: [],
        close: { show: false, position: 'topRight', tapOutsideToClose: false }
      })!
    );
    const handle = renderImageOnlyPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });
    const modal = handle.shadowRoot.querySelector('[data-testid="optikpi-modal"]') as HTMLElement;
    expect(modal.style.aspectRatio).toBe('4 / 5');
    expect(modal.style.getPropertyValue('--optikpi-image-only-max-width').trim()).toBe('560px');
    expect(modal.style.getPropertyValue('--optikpi-image-only-viewport-width-factor').trim()).toBe(
      '0.8'
    );
    handle.destroy();
  });

  it('constrains image-only width on short viewports to preserve aspect ratio', () => {
    const resolved = resolveWebPopup(
      parsePopupContent({
        version: 1,
        layout: 'imageOnly',
        size: 'md',
        image: { url: 'https://cdn.example/promo.png', alt: 'Promo' },
        buttons: [],
        close: { show: true, position: 'topRight', tapOutsideToClose: false }
      })!
    );
    const handle = renderImageOnlyPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss: vi.fn()
    });
    const modal = handle.shadowRoot.querySelector('[data-testid="optikpi-modal"]') as HTMLElement;
    const sheet = handle.shadowRoot.querySelector('style')?.textContent ?? '';
    expect(sheet).toContain('--optikpi-image-only-viewport-width-factor');
    expect(sheet).toContain('100vh - 32px');
    expect(modal.style.getPropertyValue('--optikpi-image-only-viewport-width-factor').trim()).toBe(
      '0.8'
    );
    handle.destroy();
  });

  it('dismisses image-only on Escape when the close icon is hidden', () => {
    const onDismiss = vi.fn();
    const resolved = resolveWebPopup(
      parsePopupContent({
        version: 1,
        layout: 'imageOnly',
        size: 'md',
        image: { url: 'https://cdn.example/promo.png', alt: 'Promo' },
        buttons: [],
        close: { show: false, position: 'topRight', tapOutsideToClose: true }
      })!
    );
    const handle = renderImageOnlyPopup(resolved, {
      onButtonClick: vi.fn(),
      onImageTap: vi.fn(),
      onDismiss
    });

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    handle.destroy();
  });
});
