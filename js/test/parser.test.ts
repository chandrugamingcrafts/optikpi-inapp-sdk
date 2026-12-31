import { describe, expect, it } from 'vitest';
import {
  parsePopupContent,
  resolveWebButtonAction,
  resolveWebContentLevel,
  resolveWebImage,
  resolveWebImageTapAction,
  resolveWebLayout,
  resolveWebOverlay,
  resolveMediaPlacement,
  resolveFullscreenBackground,
  resolveChannelFullBleedCoverMedia,
  resolveWebPopup,
  resolveWebSize,
  resolveWebVideo,
  usesDisplayedFullBleedBackgroundMedia,
  usesLegacyStackedPopupForLayout
} from '../src/parser';
import sampleFullscreenGif from './fixtures/sample-fullscreen-gif.json';
import sampleLegacyStackedModal from './fixtures/sample-legacy-stacked-modal.json';
import sampleModalVideo from './fixtures/sample-modal-video.json';

describe('web resolution & sample fixtures', () => {
  it('unwraps the Library { popup: {...} } envelope', () => {
    const direct = parsePopupContent(sampleModalVideo);
    const wrapped = parsePopupContent({
      popup: sampleModalVideo,
      mergeTags: [],
      applicableGameIds: [],
      customData: []
    });
    expect(direct).not.toBeNull();
    expect(wrapped).toEqual(direct);
  });

  it('preserves explicit webContentLevel for text-only legacy-placement modals', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      webContentLevel: 2,
      title: 'Centred copy',
      body: 'No media on this Web modal',
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      },
      buttons: [{ label: 'Ok', style: 'primary', action: { type: 'dismiss' } }]
    });
    expect(content).not.toBeNull();
    expect(resolveMediaPlacement(content!, 'web')).toBe('modal');
    const resolved = resolveWebPopup(content!);
    expect(resolved.legacyStacked).toBe(true);
    expect(resolved.showMedia).toBe(false);
    expect(resolved.contentLevel).toBe(2);
  });

  it('keeps Web full-bleed after stale color normalization when overlay implies background', () => {
    const legacyOverlayModal = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      fullscreenBackground: 'color',
      image: { url: 'https://cdn.example/hero.png' },
      overlay: { mode: 'solid', color: '#000000', opacity: 0.5 },
      title: 'Promo',
      buttons: [{ label: 'Ok', style: 'primary', action: { type: 'dismiss' } }]
    })!;
    expect(legacyOverlayModal.fullscreenBackground).toBeUndefined();
    expect(resolveMediaPlacement(legacyOverlayModal, 'web')).toBe('background');
    const resolved = resolveWebPopup(legacyOverlayModal);
    expect(resolved.legacyStacked).toBe(false);
    expect(resolved.showMedia).toBe(true);
    expect(resolved.overlay).not.toBeNull();
  });

  it('clears stale color fullscreenBackground on full-bleed modal parse', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      mediaPlacement: 'background',
      fullscreenBackground: 'color',
      image: { url: 'https://cdn.example/a.png' },
      overlay: { mode: 'solid', color: '#000000' }
    });
    expect(content?.fullscreenBackground).toBeUndefined();
    expect(usesDisplayedFullBleedBackgroundMedia(content!, 'web')).toBe(true);
  });

  it('resolves video background and media-only Web modals', () => {
    const videoBackground = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      webMediaPlacement: 'background',
      webFullscreenBackground: 'video',
      webVideo: { url: 'https://cdn.example/clip.mp4' },
      overlay: { mode: 'solid', color: '#000000' }
    });
    expect(videoBackground).not.toBeNull();
    expect(resolveFullscreenBackground(videoBackground!, 'web')).toBe('video');
    expect(resolveChannelFullBleedCoverMedia(videoBackground!, 'web').video?.url).toBe(
      'https://cdn.example/clip.mp4'
    );

    const mediaOnly = parsePopupContent({
      version: 1,
      layout: 'modal',
      webLayout: 'modal',
      webShowTextAndButtons: false,
      webMediaPlacement: 'background',
      webFullscreenBackground: 'image',
      image: {
        url: 'https://cdn.example/a.png',
        webTapAction: { type: 'url', value: 'https://example.com/promo' }
      },
      title: 'Hidden'
    });
    expect(mediaOnly).not.toBeNull();
    const resolved = resolveWebPopup(mediaOnly!);
    expect(resolved.title).toBeUndefined();
    expect(resolved.buttons).toHaveLength(0);
    expect(resolved.showMedia).toBe(true);
    expect(resolved.imageTapAction?.value).toBe('https://example.com/promo');
  });

  it('delivers legacy image-mode fullscreen with video-only payloads', () => {
    const legacyVideoOnly = parsePopupContent({
      version: 1,
      layout: 'fullscreen',
      fullscreenBackground: 'image',
      video: { url: 'https://cdn.example/legacy-bg.mp4' }
    })!;
    expect(usesDisplayedFullBleedBackgroundMedia(legacyVideoOnly, 'mobile')).toBe(true);
    const cover = resolveChannelFullBleedCoverMedia(legacyVideoOnly, 'mobile');
    expect(cover.video?.url).toBe('https://cdn.example/legacy-bg.mp4');
    expect(cover.image).toBeUndefined();
  });

  it('uses Web image background without inheriting mobile video on full-bleed modal', () => {
    const webImageNativeVideo = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      webMediaPlacement: 'background',
      webFullscreenBackground: 'image',
      fullscreenBackground: 'video',
      webImage: { url: 'https://cdn.example/web-hero.png', alt: 'Web still' },
      video: { url: 'https://cdn.example/mobile-only.mp4', loop: true },
      overlay: { mode: 'solid', color: '#000000' }
    })!;
    expect(resolveFullscreenBackground(webImageNativeVideo, 'web')).toBe('image');
    const cover = resolveChannelFullBleedCoverMedia(webImageNativeVideo, 'web');
    expect(cover.image?.url).toBe('https://cdn.example/web-hero.png');
    expect(cover.video).toBeUndefined();
    expect(resolveWebPopup(webImageNativeVideo).video).toBeUndefined();
  });

  it('keeps still fallback separate from video poster in cover media', () => {
    const withPosterAndStill = parsePopupContent({
      version: 1,
      layout: 'modal',
      webMediaPlacement: 'background',
      webFullscreenBackground: 'video',
      image: { url: 'https://cdn.example/still.png', alt: 'Still' },
      webVideo: {
        url: 'https://cdn.example/clip.mp4',
        posterUrl: 'https://cdn.example/poster.png'
      },
      overlay: { mode: 'solid', color: '#000000' }
    })!;
    const cover = resolveChannelFullBleedCoverMedia(withPosterAndStill, 'web');
    expect(cover.image?.url).toBe('https://cdn.example/still.png');
    expect(cover.video?.posterUrl).toBe('https://cdn.example/poster.png');
  });

  it('honors shared fullscreenBackground color on Web when webFullscreenBackground is unset', () => {
    const sharedColorFullscreen = parsePopupContent({
      version: 1,
      layout: 'fullscreen',
      size: 'md',
      mediaPlacement: 'background',
      fullscreenBackground: 'color',
      title: 'Color only',
      image: { url: 'https://cdn.example/unused.png' },
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      },
      buttons: [{ label: 'Ok', style: 'primary', action: { type: 'dismiss' } }]
    })!;
    expect(resolveFullscreenBackground(sharedColorFullscreen, 'web')).toBe('color');
    expect(usesDisplayedFullBleedBackgroundMedia(sharedColorFullscreen, 'web')).toBe(false);
    const resolved = resolveWebPopup(sharedColorFullscreen);
    expect(resolved.showMedia).toBe(false);
  });

  it('does not show full-bleed Web media when webVideoDisabled and only shared video exists', () => {
    const webVideoOff = parsePopupContent({
      version: 1,
      layout: 'fullscreen',
      size: 'lg',
      mediaPlacement: 'background',
      fullscreenBackground: 'video',
      webVideoDisabled: true,
      video: { url: 'https://cdn.example/mobile-only.mp4', loop: true },
      title: 'No Web video'
    })!;
    expect(usesDisplayedFullBleedBackgroundMedia(webVideoOff, 'web')).toBe(false);
    const resolved = resolveWebPopup(webVideoOff);
    expect(resolved.showMedia).toBe(false);
    expect(resolved.video).toBeUndefined();
    expect(resolved.image).toBeUndefined();
  });

  it('infers background placement for legacy mobile modals with overlay and no placement flags', () => {
    const legacyOverlayModal = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      image: { url: 'https://cdn.example/hero.png' },
      overlay: { mode: 'solid', color: '#000000' },
      title: 'Legacy full-bleed modal'
    })!;
    expect(resolveMediaPlacement(legacyOverlayModal, 'mobile')).toBe('background');
    expect(usesDisplayedFullBleedBackgroundMedia(legacyOverlayModal, 'mobile')).toBe(true);
  });

  it('inherits shared video on Web for native IAB modals when Web fields configure media', () => {
    const nativeIabWebModal = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'iab_300x250',
      webLayout: 'modal',
      webSize: 'lg',
      webMediaPlacement: 'background',
      webFullscreenBackground: 'video',
      video: { url: 'https://cdn.example/shared.mp4', loop: true },
      overlay: { mode: 'solid', color: '#000000' }
    })!;
    expect(resolveWebVideo(nativeIabWebModal)?.url).toBe('https://cdn.example/shared.mp4');
    expect(resolveWebPopup(nativeIabWebModal).showMedia).toBe(true);
  });

  it('blocks legacy stacked band for webFullscreenBackground color on fullscreen rows', () => {
    const colorOnlyFullscreen = parsePopupContent({
      version: 1,
      layout: 'fullscreen',
      size: 'md',
      title: 'Color only',
      body: 'No band media',
      webFullscreenBackground: 'color',
      image: { url: 'https://cdn.example/unused.png' },
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      },
      buttons: [{ label: 'Ok', style: 'primary', action: { type: 'dismiss' } }]
    })!;
    expect(resolveMediaPlacement(colorOnlyFullscreen, 'web')).toBe('modal');
    const resolved = resolveWebPopup(colorOnlyFullscreen);
    expect(resolved.legacyStacked).toBe(false);
    expect(resolved.showMedia).toBe(false);
  });

  it('treats legacy rows without placement or overlay as stacked (not full-bleed)', () => {
    const content = parsePopupContent(sampleLegacyStackedModal);
    expect(content).not.toBeNull();
    expect(resolveMediaPlacement(content!, 'web')).toBe('modal');
    expect(usesLegacyStackedPopupForLayout(content!, 'modal', 'web')).toBe(true);
    expect(usesDisplayedFullBleedBackgroundMedia(content!, 'web')).toBe(false);

    const resolved = resolveWebPopup(content!);
    expect(resolved.legacyStacked).toBe(true);
    expect(resolved.showMedia).toBe(false);
    expect(resolved.contentLevel).toBe(3);
  });

  it('parses and resolves Sample 1 (modal + MP4 video)', () => {
    const content = parsePopupContent(sampleModalVideo);
    expect(content).not.toBeNull();
    const resolved = resolveWebPopup(content!);

    expect(resolved.layout).toBe('modal');
    expect(resolved.size).toBe('md');
    expect(resolved.contentLevel).toBe(3);
    expect(resolved.legacyStacked).toBe(false);
    expect(resolved.showMedia).toBe(true);
    expect(resolved.video).toEqual({
      url: sampleModalVideo.video.url,
      loop: true,
      muted: true
    });
    expect(resolved.image).toEqual({
      url: sampleModalVideo.image.url,
      alt: 'lib-test'
    });
    // Structured overlay fields take precedence over overlay.css
    expect(resolved.overlay).toEqual({
      background: 'rgba(0,0,0,0)',
      opacity: 0.1
    });
    // Deeplink button with no webAction falls back to dismiss on Web
    expect(resolved.buttons).toHaveLength(1);
    expect(resolved.buttons[0]!.action).toEqual({ type: 'dismiss' });
  });

  it('parses and resolves Sample 2 (fullscreen + animated GIF with webAction & webImage)', () => {
    const content = parsePopupContent(sampleFullscreenGif);
    expect(content).not.toBeNull();
    const resolved = resolveWebPopup(content!);

    expect(resolved.layout).toBe('modal');
    expect(resolved.size).toBe('md');
    expect(resolved.contentLevel).toBe(3);
    expect(resolved.legacyStacked).toBe(false);
    expect(resolved.showMedia).toBe(true);
    expect(resolved.image).toEqual(sampleFullscreenGif.webImage);
    expect(resolved.overlay).toEqual({
      background: '#000000',
      opacity: 0.45
    });
    expect(resolved.buttons).toHaveLength(2);
    expect(resolved.buttons[0]!.action).toEqual({
      type: 'url',
      value: 'https://dev.optikpi.com/en/library/card/all?page=1',
      openInNewTab: true
    });
    expect(resolved.buttons[1]!.action).toEqual({
      type: 'url',
      value: 'https://dev.optikpi.com/en/library/card/all?page=1',
      openInNewTab: false
    });
  });

  it('preserves title and body when mobile imageOnly overrides to Web modal', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'imageOnly',
      size: 'md',
      webLayout: 'modal',
      title: 'Offer headline',
      body: 'Offer details',
      image: { url: 'https://cdn.example/promo.png' },
      buttons: []
    });
    expect(content).not.toBeNull();
    expect(content!.title).toBe('Offer headline');
    expect(content!.body).toBe('Offer details');

    const resolved = resolveWebPopup(content!);
    expect(resolved.layout).toBe('modal');
    expect(resolved.title).toBe('Offer headline');
    expect(resolved.body).toBe('Offer details');
  });

  it('applies Web modal rules for imageOnly rows with webLayout modal (copy, buttons, media)', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'imageOnly',
      size: 'lg',
      webLayout: 'modal',
      webSize: 'lg',
      webContentLevel: 3,
      title: 'Get Ready for the Ultimate Gaming Weekend',
      body: 'Join the gaming action this weekend!',
      buttons: [
        {
          label: 'Call to action',
          style: 'primary',
          action: { type: 'deeplink', value: 'app://cashier' }
        }
      ],
      close: { show: true, position: 'topRight', tapOutsideToClose: false },
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 0
      },
      fullscreenBackground: 'image',
      overlay: {
        mode: 'gradient',
        color: 'rgba(0,0,0,0)',
        endColor: 'rgba(0,0,0,0.8)',
        angle: 180,
        css: 'linear-gradient(180deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.8) 100%)'
      },
      image: {
        url: 'https://cdn.example/mobile.png',
        webTapAction: { type: 'url', value: 'https://example.com/home', openInNewTab: true }
      },
      webImage: { url: 'https://cdn.example/web.png', alt: 'Web still' },
      webVideo: { url: 'https://cdn.example/web.mp4', loop: true, muted: true }
    });
    expect(content).not.toBeNull();
    expect(content!.buttons).toHaveLength(1);
    expect(content!.buttons[0]!.label).toBe('Call to action');

    const resolved = resolveWebPopup(content!);
    expect(resolved.layout).toBe('modal');
    expect(resolved.size).toBe('lg');
    expect(resolved.contentLevel).toBe(3);
    expect(resolved.title).toContain('Gaming Weekend');
    expect(resolved.body).toContain('gaming action');
    expect(resolved.buttons).toHaveLength(1);
    expect(resolved.showMedia).toBe(true);
    expect(resolved.video?.url).toBe('https://cdn.example/web.mp4');
    expect(resolved.image?.url).toBe('https://cdn.example/web.png');
    expect(resolved.overlay).not.toBeNull();
  });

  it('parses webMediaPlacement and resolves Web separately from mobile mediaPlacement', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'fullscreen',
      size: 'lg',
      title: 'Headline',
      mediaPlacement: 'background',
      webMediaPlacement: 'modal',
      overlay: {
        mode: 'solid',
        color: '#000000',
        css: 'rgba(0,0,0,0.5)'
      },
      buttons: [],
      close: { show: true, position: 'topRight', tapOutsideToClose: true },
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 0
      }
    });
    expect(content).not.toBeNull();
    expect(content!.webMediaPlacement).toBe('modal');
    expect(content!.mediaPlacement).toBe('background');
    expect(resolveMediaPlacement(content!, 'mobile')).toBe('background');
    expect(resolveMediaPlacement(content!, 'web')).toBe('modal');
    expect(usesDisplayedFullBleedBackgroundMedia(content!, 'web')).toBe(false);
    expect(usesLegacyStackedPopupForLayout(content!, 'modal', 'web')).toBe(true);
  });

  it('defaults fullscreen background to image from Web media when mobile media is absent', () => {
    const content = {
      version: 1 as const,
      layout: 'fullscreen' as const,
      size: 'lg' as const,
      title: 'Headline',
      mediaPlacement: 'background' as const,
      webImage: { url: 'https://cdn.example/web-only.png', alt: 'web' },
      buttons: [],
      close: { show: true, position: 'topRight' as const, tapOutsideToClose: true },
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      }
    };
    expect(resolveFullscreenBackground(content, 'mobile')).toBe('color');
    expect(resolveFullscreenBackground(content, 'web')).toBe('image');
    expect(usesDisplayedFullBleedBackgroundMedia(content, 'web')).toBe(true);
    expect(usesDisplayedFullBleedBackgroundMedia(content, 'mobile')).toBe(false);
  });

  it('resolveWebLayout matches library Web rules', () => {
    expect(resolveWebLayout({ layout: 'modal', webLayout: 'modal' })).toBe('modal');
    expect(resolveWebLayout({ layout: 'imageOnly', webLayout: 'imageOnly' })).toBe('imageOnly');
    expect(resolveWebLayout({ layout: 'modal', webLayout: 'imageOnly' })).toBe('modal');
    expect(resolveWebLayout({ layout: 'imageOnly', webLayout: 'modal' })).toBe('modal');
    expect(resolveWebLayout({ layout: 'imageOnly' })).toBe('imageOnly');
    expect(
      resolveWebLayout({
        layout: 'imageOnly',
        webVideo: { url: 'https://cdn.example/web.mp4', loop: true, muted: true }
      })
    ).toBe('modal');
    expect(
      resolveWebLayout({ layout: 'imageOnly', webLayout: 'imageOnly' })
    ).toBe('imageOnly');
  });

  it('infers Web modal parse rules when webLayout is omitted but Web media is present', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'imageOnly',
      size: 'lg',
      title: 'Weekend headline',
      body: 'Weekend body',
      buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' } }],
      image: { url: 'https://cdn.example/mobile-portrait.png' },
      webVideo: { url: 'https://cdn.example/web-landscape.mp4', loop: true, muted: true },
      webImage: { url: 'https://cdn.example/web-landscape.png', alt: 'web' }
    });
    expect(content).not.toBeNull();
    expect(content!.title).toBe('Weekend headline');
    expect(content!.buttons).toHaveLength(1);

    const resolved = resolveWebPopup(content!);
    expect(resolved.layout).toBe('modal');
    expect(resolved.video?.url).toBe('https://cdn.example/web-landscape.mp4');
    expect(resolved.image?.url).toBe('https://cdn.example/web-landscape.png');
    expect(resolved.title).toBe('Weekend headline');
  });

  it('resolveWebPopup does not expose image tap on Web modal', () => {
    const resolved = resolveWebPopup({
      version: 1,
      layout: 'modal',
      size: 'md',
      image: {
        url: 'https://cdn.example/hero.png',
        webTapAction: { type: 'url', value: 'https://example.com/home', openInNewTab: true }
      },
      buttons: [{ label: 'Go', style: 'primary', action: { type: 'dismiss' }, sourceIndex: 0 }],
      close: { show: true, position: 'topRight', tapOutsideToClose: true },
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      }
    });
    expect(resolved.layout).toBe('modal');
    expect(resolved.imageTapAction).toBeNull();
  });

  it('resolveWebPopup uses image-only layout without copy or buttons', () => {
    const resolved = resolveWebPopup({
      version: 1,
      layout: 'imageOnly',
      size: 'md',
      webLayout: 'imageOnly',
      webSize: 'lg',
      image: {
        url: 'https://cdn.example/promo.png',
        webTapAction: { type: 'url', value: 'https://example.com', openInNewTab: true }
      },
      buttons: [],
      close: { show: true, position: 'topRight', tapOutsideToClose: true },
      theme: {
        background: '#FFFFFF',
        text: '#101828',
        primary: '#7F56D9',
        overlayOpacity: 0.5,
        radius: 16
      }
    });
    expect(resolved.layout).toBe('imageOnly');
    expect(resolved.size).toBe('lg');
    expect(resolved.buttons).toEqual([]);
    expect(resolved.imageTapAction?.value).toBe('https://example.com');
  });

  it('resolveWebSize prefers webSize and clamps IAB sizes to md', () => {
    expect(resolveWebSize({ layout: 'modal', webSize: 'sm', size: 'lg' })).toBe('sm');
    expect(resolveWebSize({ layout: 'modal', webSize: undefined, size: 'lg' })).toBe('lg');
    expect(resolveWebSize({ layout: 'modal', webSize: 'iab_300x250', size: 'lg' })).toBe('md');
    expect(resolveWebSize({ layout: 'modal', webSize: undefined, size: 'iab_320x50' })).toBe('md');
  });

  it('resolveWebContentLevel defaults to 3 (bottom) and supports 1 (top) and 2 (center)', () => {
    expect(resolveWebContentLevel({ webContentLevel: 1 })).toBe(1);
    expect(resolveWebContentLevel({ webContentLevel: 2 })).toBe(2);
    expect(resolveWebContentLevel({ webContentLevel: 3 })).toBe(3);
    expect(resolveWebContentLevel({ webContentLevel: undefined })).toBe(3);
  });

  it('resolveWebVideo prefers webVideo over video', () => {
    const webOnly = {
      url: 'https://cdn.example/web.mp4',
      loop: true,
      muted: true as const
    };
  expect(
      resolveWebVideo({
        webVideo: webOnly,
        video: { url: 'https://cdn.example/mobile.mp4', loop: true, muted: true }
      })
    ).toEqual(webOnly);
  });

  it('resolveWebImage prefers webImage over image', () => {
    expect(
      resolveWebImage({
        webImage: { url: 'https://cdn.example/web.png', alt: 'web' },
        image: { url: 'https://cdn.example/mobile.png', alt: 'mobile' }
      })
    ).toEqual({ url: 'https://cdn.example/web.png', alt: 'web' });

    expect(
      resolveWebImage({
        image: { url: 'https://cdn.example/mobile.png', alt: 'mobile' }
      })
    ).toEqual({ url: 'https://cdn.example/mobile.png', alt: 'mobile' });
  });

  it('resolveWebButtonAction handles webAction, url fallback, custom, and deeplink dismiss', () => {
    expect(
      resolveWebButtonAction({
        label: 'Open',
        style: 'primary',
        action: { type: 'deeplink', value: 'app://home' },
        sourceIndex: 0,
        webAction: { type: 'url', value: 'https://example.com', openInNewTab: true }
      })
    ).toEqual({ type: 'url', value: 'https://example.com', openInNewTab: true });

    expect(
      resolveWebButtonAction({
        label: 'Fallback URL',
        style: 'primary',
        action: { type: 'url', value: 'https://fallback.example' },
        sourceIndex: 0
      })
    ).toEqual({ type: 'url', value: 'https://fallback.example', openInNewTab: true });

    expect(
      resolveWebButtonAction({
        label: 'Deeplink only',
        style: 'primary',
        action: { type: 'deeplink', value: 'app://cashier' },
        sourceIndex: 0
      })
    ).toEqual({ type: 'dismiss' });

    expect(
      resolveWebButtonAction({
        label: 'Blank web url',
        style: 'primary',
        action: { type: 'url', value: 'https://should-not-use.example' },
        sourceIndex: 0,
        webAction: { type: 'url', value: '   ' }
      })
    ).toEqual({ type: 'dismiss' });

    expect(
      resolveWebButtonAction({
        label: 'Custom',
        style: 'secondary',
        action: { type: 'custom', customData: [{ key: 'screen', value: 'vip' }] },
        sourceIndex: 0
      })
    ).toEqual({ type: 'custom', customData: { screen: 'vip' } });
  });

  it('keeps the delivered-array index when an unknown action drops a button', () => {
    const content = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Hi',
      buttons: [
        { label: 'X', style: 'primary', action: { type: 'teleport' } },
        { label: 'Y', style: 'primary', action: { type: 'dismiss' } }
      ]
    });
    expect(content).not.toBeNull();
    expect(content!.buttons).toHaveLength(1);
    expect(content!.buttons[0]!.label).toBe('Y');
    // Rendered first, but delivered second: click events must report 1.
    expect(content!.buttons[0]!.sourceIndex).toBe(1);
  });

  it('resolveWebImageTapAction only accepts image.webTapAction with url', () => {
    expect(
      resolveWebImageTapAction({
        image: {
          url: 'https://cdn.example/a.png',
          tapAction: { type: 'url', value: 'https://mobile.example' }
        }
      })
    ).toBeNull();

    expect(
      resolveWebImageTapAction({
        image: {
          url: 'https://cdn.example/a.png',
          webTapAction: { type: 'url', value: 'https://web.example', openInNewTab: true }
        }
      })
    ).toEqual({ type: 'url', value: 'https://web.example', openInNewTab: true });
  });

  it('resolveWebOverlay prefers structured fields and falls back to css when structured fields are missing', () => {
    expect(
      resolveWebOverlay(
        { mode: 'gradient', color: '#000000', endColor: '#111111', angle: 90, css: 'red', opacity: 0.4 },
        0.5
      )
    ).toEqual({
      background: 'linear-gradient(90deg, #000000, #111111)',
      opacity: 0.4
    });

    expect(resolveWebOverlay({ css: 'rgba(164, 114, 192, 0.84)' }, 0.5)).toEqual({
      background: 'rgba(164, 114, 192, 0.84)',
      opacity: 0.5
    });
  });

  it('carries autoDismissSec through resolveWebPopup for banner and toast layouts', () => {
    const toast = parsePopupContent({
      version: 1,
      layout: 'toast',
      size: 'sm',
      title: 'Hi',
      autoDismissSec: 4.2
    })!;
    expect(resolveWebPopup(toast).autoDismissSec).toBe(5);

    const modal = parsePopupContent({
      version: 1,
      layout: 'modal',
      size: 'md',
      title: 'Modal',
      autoDismissSec: 5
    })!;
    expect(resolveWebPopup(modal).autoDismissSec).toBeUndefined();
  });
});
