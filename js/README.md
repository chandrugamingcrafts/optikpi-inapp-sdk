# optikpi-inapp (Web JS SDK)

The Web JS SDK of [optikpi-inapp-sdk](https://github.com/gamingcrafts/optikpi-inapp-sdk): OptiKPI
in-app pop-ups for browsers. Call `init` after player login and the SDK:

- fetches waiting pop-ups from `GET {baseUrl}/v1/inapp/popups`,
- renders them as an isolated Shadow DOM modal (with MP4 video + image fallback, animated GIF/image,
  overlays, themes, and responsive sizing),
- reports `impression`, `click`, and `dismiss` events in batches to `POST {baseUrl}/ingest/popup`.

Zero runtime dependencies. Ships both an **ESM** bundle (`dist/index.js`) and an **IIFE/global**
bundle (`dist/optikpi-inapp.global.js`) for `<script>` tag integration.

## Integration

### Option A: `<script>` tag (IIFE global)

```html
<script src="/path/to/optikpi-inapp.global.js"></script>
<script>
  window.OptikpiInApp.init({
    apiKey: 'YOUR_INAPP_API_KEY',
    playerToken: loginResponse.optikpiPlayerToken, // signed by your backend
    baseUrl: 'https://app.optikpi.com/apigw',
    onAction: function ({ customData }) {
      // Handle custom actions (key/value map)
      if (customData.screen === 'offers') {
        window.location.href = '/offers';
      }
    }
  });
</script>
```

### Option B: ES module / bundler (npm)

```ts
import { OptikpiInApp } from 'optikpi-inapp';

await OptikpiInApp.init({
  apiKey: 'YOUR_INAPP_API_KEY',
  playerToken: loginResponse.optikpiPlayerToken,
  baseUrl: 'https://app.optikpi.com/apigw',
  onAction: ({ customData }) => {
    if (customData.screen === 'offers') {
      router.push('/offers');
    }
  }
});
```

### Session refresh & logout

When your backend issues a refreshed player token:

```ts
await OptikpiInApp.setPlayerToken(newToken);
```

On logout:

```ts
OptikpiInApp.logout();
```

### Debugging & local preview

```ts
OptikpiInApp.setDebug(true); // logs with [OptikpiInApp] prefix
OptikpiInApp.showTest(samplePopupContent); // draws immediately without sending events
```

## Web behavior

- **Layouts**: `resolveWebLayout` supports **`modal`** and **`imageOnly`** (see
  `WEB_POPUP_LAYOUTS`). Mobile `fullscreen` still maps to **modal** on Web. Stale
  `webLayout: 'imageOnly'` with `layout: 'modal'` maps to modal; `webLayout: 'modal'` wins over
  mobile `layout: 'imageOnly'`.
- **Sizes** (`WEB_SDK_MODAL_WIDTH_PX` / min-heights): `sm` **400×250**, `md` **560×390**, `lg`
  **720×500** px cards (same as the OptikPI content editor Web preview). Effective size is
  `webSize ?? size` clamped to `sm | md | lg` (IAB sizes map to `md`; no IAB on Web).
- **Image only**: One tappable image/video card (`image.webTapAction` required for taps). `lg` uses
  **16:9**; `sm` / `md` use **4:5**. Close button and backdrop dimming follow `close` /
  `theme.overlayOpacity`.
- **Modal content placement**: `webContentLevel` `1` = top, `2` = center, `3` (default) = bottom.
  On **image-only**, placement applies on **md/lg** only (`supportsWebImageOnlyContentPosition`);
  `sm` stays centred.
- **Media**: `webImage ?? image` is used for still/animated images (GIF/JPEG/PNG/WebP and
  `gradient:#a,#b` placeholders). When `video` is present, an autoplaying, muted, looping,
  `playsInline` MP4 `<video>` is rendered with `posterUrl` (or the still image) as poster, and
  automatically falls back to the still image if video playback/loading errors.
- **Overlay**: Screen backdrop dimming uses `theme.overlayOpacity`. Media overlay prefers structured
  `overlay` fields (`mode`, `color`, `endColor`, `angle`, `opacity`) and falls back to `overlay.css`
  only if structured fields are absent.
- **Web actions**:
  - Button clicks use `button.webAction` when present: `url` opens the link (`openInNewTab: true`
    uses `target="_blank"` with `noopener,noreferrer`; otherwise `_self`), and `dismiss` (or a blank
    URL) closes the modal.
  - When `button.webAction` is absent and `button.action.type === 'url'`, `button.action.value` is
    opened in a new tab (`target="_blank"`).
  - When `button.webAction` is absent and `button.action.type === 'custom'`, `onAction({ customData })`
    is invoked after closing and tracking the click.
  - Mobile `deeplink` actions without a `webAction` never invoke a deeplink on Web; they simply
    close the modal.
  - **Image-only** layout: image taps use `image.webTapAction` (`url` only). Without it, media is
    not tappable.
  - **Modal** layout: hero media is not tappable on Web; use button `webAction` / `action` for
    navigation.
- **Storage & events**: Shown pop-up IDs, queued events (up to 500 across players), and dedupe keys
  are persisted in `localStorage` under `optikpi_inapp.*`. Events flush ~2 s after the last event,
  at `init`, after fetches, and with `keepalive: true` on `pagehide` / `visibilitychange`.

## Development

Run inside `js/`:

```bash
npm install
npm run typecheck
npm test
npm run build
```
