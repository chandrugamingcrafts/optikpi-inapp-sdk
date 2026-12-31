import 'dart:ui' show Color;

/* Dart port of the content contract, app_next `app/shared/popup/popup.types.ts` on dev.
   Field for field; the parsing rules are the Flutter side's own:
   - unknown fields are ignored;
   - an unknown layout (or a `version` other than 1) makes the whole pop-up unusable, so
     `PopupContent.tryParse` returns null and the caller skips it;
   - anything else that is missing or invalid falls back to the value the web builder would
     have produced (`applyLayout` in popup.types.ts), so a slightly wrong payload still renders.
     The exception is a missing `autoDismissSec`, which means stay up (the builder's "Never"). */

enum PopupLayout { modal, fullscreen, bottomSheet, banner, toast, imageOnly }

enum PopupSize { sm, md, lg, iab_300x250, iab_320x50 }

enum PopupPosition { top, bottom, center, topRight, bottomRight }

enum PopupActionType { deeplink, url, dismiss, custom }

enum PopupButtonStyle { primary, secondary }

enum PopupClosePosition { topRight, topLeft }

enum PopupFullscreenBackground { image, video, color }

enum PopupMediaPlacement { modal, background }

enum PopupOverlayMode { solid, gradient }

enum PopupContentLevel {
  level1(1),
  level2(2),
  level3(3),
  level4(4);

  const PopupContentLevel(this.value);

  final int value;

  static PopupContentLevel? tryParse(Object? raw) {
    if (raw is int) {
      for (final level in values) {
        if (level.value == raw) return level;
      }
    }
    return null;
  }
}

enum PopupWebLayout { modal, imageOnly }

enum PopupWebActionType { url, dismiss }

T? _enumByName<T extends Enum>(List<T> values, Object? name) {
  if (name is! String) return null;
  for (final value in values) {
    if (value.name == name) return value;
  }
  return null;
}

String? _string(Object? value) => value is String ? value : null;

bool? _bool(Object? value) => value is bool ? value : null;

Map<String, dynamic>? _map(Object? value) => value is Map ? value.cast<String, dynamic>() : null;

/// The usable pairs of a `customData` array. An entry without a non-blank string key and a string
/// value is dropped. A repeated key keeps its last value, as in an FCM data payload.
Map<String, String> _customData(Object? json) {
  final data = <String, String>{};
  if (json is! List) return data;
  for (final entry in json) {
    final map = _map(entry);
    final key = _string(map?['key'])?.trim();
    final value = _string(map?['value']);
    if (key != null && key.isNotEmpty && value != null) data[key] = value;
  }
  return data;
}

/// Which sizes, positions and how many buttons each layout allows (`POPUP_LAYOUTS`).
class PopupLayoutSpec {
  const PopupLayoutSpec({
    required this.layout,
    required this.sizes,
    this.positions,
    required this.hasText,
    required this.maxButtons,
    required this.autoDismiss,
  });

  final PopupLayout layout;
  final List<PopupSize> sizes;
  final List<PopupPosition>? positions;
  final bool hasText;
  final int maxButtons;
  final bool autoDismiss;

  static const Map<PopupLayout, PopupLayoutSpec> all = {
    PopupLayout.modal: PopupLayoutSpec(
      layout: PopupLayout.modal,
      sizes: [PopupSize.sm, PopupSize.md, PopupSize.lg, PopupSize.iab_300x250],
      hasText: true,
      maxButtons: 2,
      autoDismiss: false,
    ),
    PopupLayout.fullscreen: PopupLayoutSpec(
      layout: PopupLayout.fullscreen,
      sizes: [PopupSize.lg],
      hasText: true,
      maxButtons: 2,
      autoDismiss: false,
    ),
    PopupLayout.bottomSheet: PopupLayoutSpec(
      layout: PopupLayout.bottomSheet,
      sizes: [PopupSize.sm, PopupSize.md, PopupSize.lg],
      hasText: true,
      maxButtons: 2,
      autoDismiss: false,
    ),
    PopupLayout.banner: PopupLayoutSpec(
      layout: PopupLayout.banner,
      sizes: [PopupSize.md, PopupSize.iab_320x50],
      positions: [PopupPosition.top, PopupPosition.bottom],
      hasText: true,
      maxButtons: 1,
      autoDismiss: true,
    ),
    PopupLayout.toast: PopupLayoutSpec(
      layout: PopupLayout.toast,
      sizes: [PopupSize.sm, PopupSize.md],
      positions: [PopupPosition.topRight, PopupPosition.bottomRight],
      hasText: true,
      maxButtons: 1,
      autoDismiss: true,
    ),
    PopupLayout.imageOnly: PopupLayoutSpec(
      layout: PopupLayout.imageOnly,
      sizes: [PopupSize.md, PopupSize.lg, PopupSize.iab_300x250],
      hasText: false,
      maxButtons: 0,
      autoDismiss: false,
    ),
  };
}

class PopupAction {
  const PopupAction({required this.type, this.value, this.customData});

  final PopupActionType type;
  final String? value;

  /// The key/value pairs of a `custom` action, for the app's `onCustomAction`.
  final Map<String, String>? customData;

  /// Null when the type is unknown. A deeplink or url without a value, or a custom action with no
  /// usable pairs, acts as dismiss.
  static PopupAction? tryParse(Object? json) {
    final map = _map(json);
    final type = _enumByName(PopupActionType.values, map?['type']);
    if (type == null) return null;
    if (type == PopupActionType.custom) {
      final data = _customData(map!['customData']);
      if (data.isEmpty) return const PopupAction(type: PopupActionType.dismiss);
      return PopupAction(type: type, customData: Map.unmodifiable(data));
    }
    final value = _string(map!['value'])?.trim();
    if (type != PopupActionType.dismiss && (value == null || value.isEmpty)) {
      return const PopupAction(type: PopupActionType.dismiss);
    }
    return PopupAction(type: type, value: type == PopupActionType.dismiss ? null : value);
  }

  Map<String, dynamic> toJson() => {
    'type': type.name,
    if (value != null) 'value': value,
    if (customData != null)
      'customData': [
        for (final MapEntry(:key, :value) in customData!.entries) {'key': key, 'value': value},
      ],
  };
}

/// Web SDK only button action. Parsed losslessly on Flutter and ignored for rendering.
class PopupWebAction {
  const PopupWebAction({required this.type, this.value, this.openInNewTab});

  final PopupWebActionType type;
  final String? value;
  final bool? openInNewTab;

  static PopupWebAction? tryParse(Object? json) {
    final map = _map(json);
    final type = _enumByName(PopupWebActionType.values, map?['type']);
    if (type == null) return null;
    return PopupWebAction(
      type: type,
      value: _string(map!['value']),
      openInNewTab: map['openInNewTab'] is bool ? map['openInNewTab'] as bool : null,
    );
  }

  Map<String, dynamic> toJson() => {
    'type': type.name,
    if (value != null) 'value': value,
    if (openInNewTab != null) 'openInNewTab': openInNewTab,
  };
}

/// Web SDK only image tap action. Parsed losslessly on Flutter and ignored for rendering.
class PopupWebTapAction {
  const PopupWebTapAction({this.value, this.openInNewTab});

  final String? value;
  final bool? openInNewTab;

  static PopupWebTapAction? tryParse(Object? json) {
    final map = _map(json);
    if (map == null || map['type'] != 'url') return null;
    return PopupWebTapAction(
      value: _string(map['value']),
      openInNewTab: map['openInNewTab'] is bool ? map['openInNewTab'] as bool : null,
    );
  }

  Map<String, dynamic> toJson() => {
    'type': 'url',
    if (value != null) 'value': value,
    if (openInNewTab != null) 'openInNewTab': openInNewTab,
  };
}

/// Web SDK only landscape image. Parsed losslessly on Flutter and ignored for rendering.
class PopupWebImage {
  const PopupWebImage({required this.url, this.alt});

  final String url;
  final String? alt;

  static PopupWebImage? tryParse(Object? json) {
    final map = _map(json);
    final url = _string(map?['url'])?.trim();
    if (url == null || url.isEmpty) return null;
    return PopupWebImage(url: url, alt: _string(map!['alt']));
  }

  Map<String, dynamic> toJson() => {'url': url, if (alt != null) 'alt': alt};
}

class PopupButton {
  const PopupButton({
    required this.label,
    required this.style,
    required this.action,
    this.webAction,
  });

  final String label;
  final PopupButtonStyle style;
  final PopupAction action;
  final PopupWebAction? webAction;

  /// Null when the action is missing or unknown: a button we can't act on is not drawn.
  static PopupButton? tryParse(Object? json) {
    final map = _map(json);
    if (map == null) return null;
    final action = PopupAction.tryParse(map['action']);
    if (action == null) return null;
    return PopupButton(
      label: _string(map['label']) ?? '',
      style: _enumByName(PopupButtonStyle.values, map['style']) ?? PopupButtonStyle.primary,
      action: action,
      webAction: PopupWebAction.tryParse(map['webAction']),
    );
  }

  Map<String, dynamic> toJson() => {
    'label': label,
    'style': style.name,
    'action': action.toJson(),
    if (webAction != null) 'webAction': webAction!.toJson(),
  };
}

class PopupImage {
  const PopupImage({required this.url, this.alt, this.tapAction, this.webTapAction});

  /// An image URL, or `gradient:#a,#b` for a placeholder gradient.
  final String url;
  final String? alt;
  final PopupAction? tapAction;
  final PopupWebTapAction? webTapAction;

  static PopupImage? tryParse(Object? json) {
    final map = _map(json);
    final url = _string(map?['url'])?.trim();
    if (url == null || url.isEmpty) return null;
    return PopupImage(
      url: url,
      alt: _string(map!['alt']),
      tapAction: PopupAction.tryParse(map['tapAction']),
      webTapAction: PopupWebTapAction.tryParse(map['webTapAction']),
    );
  }

  bool get isGradient => url.startsWith('gradient:');

  /// The two stops of a `gradient:` url. Bad colours fall back to grey.
  List<Color> get gradientColors {
    final parts = url.substring('gradient:'.length).split(',');
    const fallback = Color(0xFF98A2B3);
    final from = parsePopupColor(parts.isNotEmpty ? parts[0] : null) ?? fallback;
    final to = parsePopupColor(parts.length > 1 ? parts[1] : null) ?? from;
    return [from, to];
  }

  Map<String, dynamic> toJson() => {
    'url': url,
    if (alt != null) 'alt': alt,
    if (tapAction != null) 'tapAction': tapAction!.toJson(),
    if (webTapAction != null) 'webTapAction': webTapAction!.toJson(),
  };
}

/// Optional looping muted MP4 video background. `image` stays required as the fallback.
class PopupVideo {
  const PopupVideo({required this.url, this.posterUrl, this.loop = true, this.muted = true});

  final String url;
  final String? posterUrl;
  final bool loop;

  /// Always true for v1 per contract.
  final bool muted;

  static PopupVideo? tryParse(Object? json) {
    final map = _map(json);
    final url = _string(map?['url'])?.trim();
    if (url == null || url.isEmpty) return null;
    final posterUrl = _string(map!['posterUrl'])?.trim();
    return PopupVideo(
      url: url,
      posterUrl: posterUrl != null && posterUrl.isNotEmpty ? posterUrl : null,
      loop: map['loop'] is bool ? map['loop'] as bool : true,
      muted: true,
    );
  }

  Map<String, dynamic> toJson() => {
    'url': url,
    if (posterUrl != null) 'posterUrl': posterUrl,
    'loop': loop,
    'muted': muted,
  };
}

/// Solid or linear-gradient overlay drawn above a media background.
class PopupOverlay {
  const PopupOverlay({
    required this.mode,
    required this.color,
    this.endColor,
    this.angle = 180,
    this.css,
    this.opacity,
  });

  final PopupOverlayMode mode;
  final Color color;
  final Color? endColor;

  /// Gradient angle in degrees (180 = top to bottom).
  final double angle;

  /// Web-generated CSS color or gradient string; preserved losslessly. Native rendering uses the
  /// structured fields above.
  final String? css;

  /// 0–1 opacity for the overlay layer (falls back to `theme.overlayOpacity` when null).
  final double? opacity;

  static PopupOverlay? tryParse(Object? json) {
    final map = _map(json);
    if (map == null) return null;
    final mode = _enumByName(PopupOverlayMode.values, map['mode']);
    final color = parsePopupOverlayColor(map['color']);
    if (mode == null || color == null) return null;
    final angle = map['angle'];
    final opacity = map['opacity'];
    return PopupOverlay(
      mode: mode,
      color: color,
      endColor: parsePopupOverlayColor(map['endColor']),
      angle: angle is num && angle.isFinite ? angle.toDouble() : 180.0,
      css: _string(map['css']),
      opacity: opacity is num && opacity.isFinite ? opacity.toDouble().clamp(0.0, 1.0) : null,
    );
  }

  Map<String, dynamic> toJson() => {
    'mode': mode.name,
    'color': _colorToHex(color),
    if (endColor != null) 'endColor': _colorToHex(endColor!),
    'angle': angle,
    if (css != null) 'css': css,
    if (opacity != null) 'opacity': opacity,
  };
}

class PopupClose {
  const PopupClose({
    this.show = true,
    this.position = PopupClosePosition.topRight,
    this.tapOutsideToClose = true,
  });

  final bool show;
  final PopupClosePosition position;
  final bool tapOutsideToClose;

  static PopupClose parse(Object? json) {
    final map = _map(json);
    if (map == null) return const PopupClose();
    return PopupClose(
      show: map['show'] is bool ? map['show'] as bool : true,
      position:
          _enumByName(PopupClosePosition.values, map['position']) ?? PopupClosePosition.topRight,
      tapOutsideToClose: map['tapOutsideToClose'] is bool ? map['tapOutsideToClose'] as bool : true,
    );
  }

  Map<String, dynamic> toJson() => {
    'show': show,
    'position': position.name,
    'tapOutsideToClose': tapOutsideToClose,
  };
}

/// `#RGB`, `#RRGGBB` or `#RRGGBBAA` (CSS order). Anything else is null.
Color? parsePopupColor(Object? value) {
  if (value is! String) return null;
  var hex = value.trim();
  if (!hex.startsWith('#')) return null;
  hex = hex.substring(1);
  if (!RegExp(r'^[0-9a-fA-F]+$').hasMatch(hex)) return null;
  if (hex.length == 3) {
    hex = hex.split('').map((c) => '$c$c').join();
  }
  if (hex.length == 6) return Color(int.parse('FF$hex', radix: 16));
  if (hex.length == 8) {
    return Color(int.parse('${hex.substring(6)}${hex.substring(0, 6)}', radix: 16));
  }
  return null;
}

final RegExp _rgbaPattern = RegExp(
  r'^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9]*\.?[0-9]+))?\s*\)$',
  caseSensitive: false,
);

/// Parses a CSS hex colour (`#RGB`, `#RRGGBB`, `#RRGGBBAA`), `transparent`, `rgb(...)`, or
/// `rgba(...)` for [PopupOverlay].
Color? parsePopupOverlayColor(Object? value) {
  final hex = parsePopupColor(value);
  if (hex != null) return hex;
  if (value is! String) return null;
  final trimmed = value.trim();
  if (trimmed.toLowerCase() == 'transparent') return const Color(0x00000000);
  final match = _rgbaPattern.firstMatch(trimmed);
  if (match == null) return null;
  final r = int.tryParse(match.group(1)!);
  final g = int.tryParse(match.group(2)!);
  final b = int.tryParse(match.group(3)!);
  if (r == null || g == null || b == null || r > 255 || g > 255 || b > 255) return null;
  final aRaw = match.group(4);
  final alpha =
      aRaw == null
          ? 255
          : ((double.tryParse(aRaw) ?? 1.0).clamp(0.0, 1.0) * 255).round().clamp(0, 255);
  return Color.fromARGB(alpha, r, g, b);
}

String _colorToHex(Color color) {
  final argb = color.toARGB32();
  final rgb = (argb & 0xFFFFFF).toRadixString(16).padLeft(6, '0').toUpperCase();
  final alpha = argb >>> 24;
  return alpha == 0xFF ? '#$rgb' : '#$rgb${alpha.toRadixString(16).padLeft(2, '0').toUpperCase()}';
}

class PopupTheme {
  const PopupTheme({
    this.background = const Color(0xFFFFFFFF),
    this.text = const Color(0xFF101828),
    this.primary = const Color(0xFF7F56D9),
    this.overlayOpacity = 0.5,
    this.radius = 16,
  });

  final Color background;
  final Color text;
  final Color primary;

  /// 0–1
  final double overlayOpacity;
  final double radius;

  /// Missing or bad values fall back to the builder's light theme, one field at a time.
  static PopupTheme parse(Object? json) {
    const fallback = PopupTheme();
    final map = _map(json);
    if (map == null) return fallback;
    final opacity = map['overlayOpacity'];
    final radius = map['radius'];
    return PopupTheme(
      background: parsePopupColor(map['background']) ?? fallback.background,
      text: parsePopupColor(map['text']) ?? fallback.text,
      primary: parsePopupColor(map['primary']) ?? fallback.primary,
      overlayOpacity:
          opacity is num && opacity.isFinite
              ? opacity.toDouble().clamp(0.0, 1.0)
              : fallback.overlayOpacity,
      radius: radius is num && radius.isFinite && radius >= 0 ? radius.toDouble() : fallback.radius,
    );
  }

  /// Same rule as `isDark` in PopupRenderer.tsx (perceived brightness below 140).
  bool get isDarkBackground {
    final argb = background.toARGB32();
    final r = (argb >> 16) & 0xFF, g = (argb >> 8) & 0xFF, b = argb & 0xFF;
    return r * 0.299 + g * 0.587 + b * 0.114 < 140;
  }

  Map<String, dynamic> toJson() => {
    'background': _colorToHex(background),
    'text': _colorToHex(text),
    'primary': _colorToHex(primary),
    'overlayOpacity': overlayOpacity,
    'radius': radius,
  };
}

enum PopupDeliveryUnit { minutes, hours, days }

/// Campaign-only, carried for completeness: the server applies it, the app never reads it.
class PopupDelivery {
  const PopupDelivery({required this.value, required this.unit, this.customEndsAt, this.timeZone});

  final num value;
  final PopupDeliveryUnit unit;
  final String? customEndsAt;
  final String? timeZone;

  static PopupDelivery? tryParse(Object? json) {
    final map = _map(json);
    final availableFor = _map(map?['availableFor']);
    final value = availableFor?['value'];
    final unit = _enumByName(PopupDeliveryUnit.values, availableFor?['unit']);
    if (value is! num || unit == null) return null;
    return PopupDelivery(
      value: value,
      unit: unit,
      customEndsAt: _string(map!['customEndsAt']),
      timeZone: _string(map['timeZone']),
    );
  }

  Map<String, dynamic> toJson() => {
    'availableFor': {'value': value, 'unit': unit.name},
    if (customEndsAt != null) 'customEndsAt': customEndsAt,
    if (timeZone != null) 'timeZone': timeZone,
  };
}

class PopupContent {
  const PopupContent({
    this.version = 1,
    required this.layout,
    required this.size,
    this.position,
    this.image,
    this.video,
    this.title,
    this.body,
    this.buttons = const [],
    this.close = const PopupClose(),
    this.theme = const PopupTheme(),
    this.autoDismissSec,
    this.mergeTags,
    this.delivery,
    this.fullscreenBackground,
    this.mediaPlacement,
    this.overlay,
    this.showTextAndButtons,
    this.contentTextRequired,
    this.contentLevel = PopupContentLevel.level4,
    this.webLayout,
    this.webSize,
    this.webContentLevel,
    this.webImage,
  });

  final int version;
  final PopupLayout layout;
  final PopupSize size;

  /// banner / toast only
  final PopupPosition? position;
  final PopupImage? image;
  final PopupVideo? video;

  /// Merge tags arrive already filled by the server; shown as is.
  final String? title;
  final String? body;

  /// 0–2, never more than the layout allows.
  final List<PopupButton> buttons;
  final PopupClose close;
  final PopupTheme theme;

  /// banner / toast only
  final int? autoDismissSec;
  final List<String>? mergeTags;
  final PopupDelivery? delivery;

  /// Explicit background mode when provided. Use [effectiveFullscreenBackground] when rendering.
  final PopupFullscreenBackground? fullscreenBackground;

  /// Whether image/video fills the popup or stays in the card band (`modal`). Omitted on older rows.
  final PopupMediaPlacement? mediaPlacement;
  final PopupOverlay? overlay;

  /// When false, title, body and buttons are hidden (media-only modal after imageOnly migration).
  final bool? showTextAndButtons;

  /// Legacy flag; `false` hides copy like [showTextAndButtons] when that field is omitted.
  final bool? contentTextRequired;

  final PopupContentLevel contentLevel;

  // Web SDK only fields: parsed losslessly, ignored for native rendering.
  final PopupWebLayout? webLayout;
  final PopupSize? webSize;
  final int? webContentLevel;
  final PopupWebImage? webImage;

  PopupLayoutSpec get spec => PopupLayoutSpec.all[layout]!;

  bool get hasMedia => image != null || video != null;

  /// Resolves full-bleed background type on mobile (matches `resolveFullscreenBackground` mobile).
  PopupFullscreenBackground resolveFullscreenBackground() {
    if (fullscreenBackground != null) return fullscreenBackground!;
    if (image != null) return PopupFullscreenBackground.image;
    if (video != null) return PopupFullscreenBackground.video;
    return PopupFullscreenBackground.color;
  }

  /// Same as [resolveFullscreenBackground]; name kept for older call sites.
  PopupFullscreenBackground get effectiveFullscreenBackground => resolveFullscreenBackground();

  /// True when title, body and buttons render (default on).
  bool resolveShowTextAndButtons() {
    if (showTextAndButtons != null) return showTextAndButtons!;
    if (contentTextRequired == false) return false;
    return true;
  }

  /// Image taps without `tapAction` still dismiss on imageOnly and media-only full-bleed modals.
  bool isMediaOnlyTapTarget() =>
      layout == PopupLayout.imageOnly ||
      (!resolveShowTextAndButtons() && usesDisplayedFullBleedBackgroundMedia());

  /// Port of `resolveMediaPlacement` in popup.types.ts.
  PopupMediaPlacement resolveMediaPlacement() {
    if (mediaPlacement == PopupMediaPlacement.background) {
      return PopupMediaPlacement.background;
    }
    if (mediaPlacement == PopupMediaPlacement.modal) {
      return PopupMediaPlacement.modal;
    }
    if ((layout == PopupLayout.fullscreen || layout == PopupLayout.modal) &&
        fullscreenBackground == null &&
        overlay == null) {
      return PopupMediaPlacement.modal;
    }
    return PopupMediaPlacement.background;
  }

  /// Card-band media for modal/fullscreen (original layout before full-bleed backgrounds).
  bool usesLegacyStackedPopup() =>
      (layout == PopupLayout.fullscreen || layout == PopupLayout.modal) &&
      resolveMediaPlacement() == PopupMediaPlacement.modal;

  /// True when native mobile should paint full-bleed media (`usesDisplayedFullBleedBackgroundMedia` mobile).
  bool usesDisplayedFullBleedBackgroundMedia() {
    if (layout == PopupLayout.modal && size == PopupSize.iab_300x250) return false;
    if (usesLegacyStackedPopup()) return false;
    if (resolveMediaPlacement() != PopupMediaPlacement.background) return false;
    final backgroundType = resolveFullscreenBackground();
    if (backgroundType == PopupFullscreenBackground.color) return false;
    if (layout == PopupLayout.fullscreen) {
      return _hasDeliverableBackgroundAsset(backgroundType);
    }
    if (fullscreenBackground != null) {
      return _hasDeliverableBackgroundAsset(backgroundType);
    }
    return image != null || video != null;
  }

  bool _hasDeliverableBackgroundAsset(PopupFullscreenBackground type) => switch (type) {
    PopupFullscreenBackground.color => false,
    PopupFullscreenBackground.video => video != null,
    PopupFullscreenBackground.image =>
      image != null || _usesLegacyImageModeFullBleedVideo(),
  };

  bool _usesLegacyImageModeFullBleedVideo() {
    if (fullscreenBackground == PopupFullscreenBackground.video ||
        fullscreenBackground == PopupFullscreenBackground.color) {
      return false;
    }
    final backgroundVideo = video;
    if (backgroundVideo == null) return false;
    if (fullscreenBackground == PopupFullscreenBackground.image) return true;
    return resolveFullscreenBackground() == PopupFullscreenBackground.image;
  }

  /// Image and video for full-bleed cover rendering (`resolveChannelFullBleedCoverMedia` mobile).
  ({PopupImage? image, PopupVideo? video}) resolveChannelFullBleedCoverMedia() {
    final backgroundType = resolveFullscreenBackground();
    if (backgroundType == PopupFullscreenBackground.color) {
      return (image: null, video: null);
    }
    if (backgroundType == PopupFullscreenBackground.image) {
      if (_usesLegacyImageModeFullBleedVideo()) {
        return _videoFullBleedCoverMedia(video!);
      }
      return (image: image, video: null);
    }
    final backgroundVideo = video;
    if (backgroundVideo == null) {
      return (image: null, video: null);
    }
    return _videoFullBleedCoverMedia(backgroundVideo);
  }

  ({PopupImage? image, PopupVideo? video}) _videoFullBleedCoverMedia(PopupVideo backgroundVideo) {
    return (image: image, video: backgroundVideo);
  }

  /// Clears a stale `fullscreenBackground: color` on modals that still deliver full-bleed media.
  static PopupFullscreenBackground? normalizeFullscreenBackgroundForDelivery(
    PopupLayout layout,
    PopupFullscreenBackground? explicit,
    PopupMediaPlacement? placement,
    PopupOverlay? overlay,
    PopupImage? image,
    PopupVideo? video,
  ) {
    if (layout != PopupLayout.modal) return explicit;
    final hasChannelMedia = image != null || video != null;
    if (!hasChannelMedia || explicit != PopupFullscreenBackground.color) return explicit;
    if (placement != PopupMediaPlacement.background && overlay == null) return explicit;
    return null;
  }

  /// Whether the overlay will build video playback for this payload (matches Java/Android).
  bool rendersVideoMedia() {
    if (video == null) return false;
    if (layout == PopupLayout.imageOnly) return true;
    if (layout == PopupLayout.modal || layout == PopupLayout.fullscreen) {
      if (size == PopupSize.iab_300x250) return false;
      if (usesDisplayedFullBleedBackgroundMedia()) {
        return resolveChannelFullBleedCoverMedia().video != null;
      }
      if (usesLegacyStackedPopup() && hasMedia) return true;
      return false;
    }
    return false;
  }

  /// Whether a still image layer may draw for this payload (matches Java/Android `drawsImage`).
  bool drawsImage() {
    if (image == null) return false;
    switch (layout) {
      case PopupLayout.modal:
      case PopupLayout.fullscreen:
        if (size == PopupSize.iab_300x250) return false;
        if (usesDisplayedFullBleedBackgroundMedia()) {
          return resolveChannelFullBleedCoverMedia().image != null;
        }
        if (usesLegacyStackedPopup() && hasMedia) return true;
        return false;
      case PopupLayout.bottomSheet:
        return size != PopupSize.sm;
      case PopupLayout.toast:
        return size == PopupSize.md;
      default:
        return true;
    }
  }

  /// Same as [usesDisplayedFullBleedBackgroundMedia]; kept for tests written before placement landed.
  bool get hasMediaBackground => usesDisplayedFullBleedBackgroundMedia();

  /// Large mobile modal: levels 1–3 only; fullscreen bottom (4) maps to modal bottom (3).
  static int normalizeMobileModalContentLevelValue(int? raw) {
    final level = raw ?? 2;
    if (level == 1 || level == 2) return level;
    if (level == 3 || level == 4) return 3;
    return 2;
  }

  /// Modal content level for mobile full-bleed modals (matches `resolveMobileModalContentLevel`).
  PopupContentLevel resolveMobileModalContentLevel() {
    if (size == PopupSize.lg) {
      final normalized = normalizeMobileModalContentLevelValue(contentLevel.value);
      return PopupContentLevel.values.firstWhere((level) => level.value == normalized);
    }
    final value = contentLevel.value;
    if (value >= 1 && value <= 4) return contentLevel;
    return PopupContentLevel.level4;
  }

  /// Poster image for [video]: explicit `video.posterUrl`, else `image.url` (skipping `gradient:`).
  String? get effectiveVideoPosterUrl {
    final poster = video?.posterUrl;
    if (poster != null && poster.isNotEmpty) return poster;
    final img = image;
    if (img != null && !img.isGradient) return img.url;
    return null;
  }

  /// Null when the layout is unknown or the version is not 1: skip the pop-up.
  static PopupContent? tryParse(Object? json) {
    final map = _map(json);
    if (map == null) return null;
    final version = map['version'];
    if (version != null && version != 1) return null;
    final layout = _enumByName(PopupLayout.values, map['layout']);
    if (layout == null) return null;
    final spec = PopupLayoutSpec.all[layout]!;

    final size = _enumByName(PopupSize.values, map['size']);
    final position = _enumByName(PopupPosition.values, map['position']);
    final image = PopupImage.tryParse(map['image']);
    final video = PopupVideo.tryParse(map['video']);
    final buttons = (map['buttons'] is List ? map['buttons'] as List : const [])
        .map(PopupButton.tryParse)
        .whereType<PopupButton>()
        .take(spec.maxButtons)
        .toList(growable: false);
    final autoDismiss = map['autoDismissSec'];
    final mergeTags = map['mergeTags'];
    final explicitBackground = _enumByName(
      PopupFullscreenBackground.values,
      map['fullscreenBackground'],
    );
    final explicitPlacement = _enumByName(PopupMediaPlacement.values, map['mediaPlacement']);
    final overlay = PopupOverlay.tryParse(map['overlay']);
    final showTextAndButtons = _bool(map['showTextAndButtons']);
    final contentTextRequired = _bool(map['contentTextRequired']);
    final fullscreenBackground = normalizeFullscreenBackgroundForDelivery(
      layout,
      explicitBackground,
      explicitPlacement,
      overlay,
      image,
      video,
    );
    final webContentLevelRaw = map['webContentLevel'];
    final webContentLevel =
        webContentLevelRaw is int && webContentLevelRaw >= 1 && webContentLevelRaw <= 3
            ? webContentLevelRaw
            : null;

    return PopupContent(
      layout: layout,
      size: size != null && spec.sizes.contains(size) ? size : spec.sizes.first,
      position:
          spec.positions == null
              ? null
              : (position != null && spec.positions!.contains(position)
                  ? position
                  : spec.positions!.first),
      image: image,
      video: video,
      title: spec.hasText ? _string(map['title']) : null,
      body: spec.hasText ? _string(map['body']) : null,
      buttons: buttons,
      close: PopupClose.parse(map['close']),
      theme: PopupTheme.parse(map['theme']),
      // Missing, 0 or less means stay up: the builder saves its "Never" choice as a missing value.
      autoDismissSec:
          !spec.autoDismiss
              ? null
              : (autoDismiss is num && autoDismiss.isFinite && autoDismiss > 0
                  ? autoDismiss.ceil()
                  : null),
      mergeTags: mergeTags is List ? mergeTags.whereType<String>().toList(growable: false) : null,
      delivery: PopupDelivery.tryParse(map['delivery']),
      fullscreenBackground: fullscreenBackground,
      mediaPlacement: explicitPlacement,
      overlay: overlay,
      showTextAndButtons: showTextAndButtons,
      contentTextRequired: contentTextRequired,
      contentLevel: PopupContentLevel.tryParse(map['contentLevel']) ?? PopupContentLevel.level4,
      webLayout: _enumByName(PopupWebLayout.values, map['webLayout']),
      webSize: _enumByName(PopupSize.values, map['webSize']),
      webContentLevel: webContentLevel,
      webImage: PopupWebImage.tryParse(map['webImage']),
    );
  }

  Map<String, dynamic> toJson() => {
    'version': version,
    'layout': layout.name,
    'size': size.name,
    if (position != null) 'position': position!.name,
    if (image != null) 'image': image!.toJson(),
    if (video != null) 'video': video!.toJson(),
    if (title != null) 'title': title,
    if (body != null) 'body': body,
    'buttons': buttons.map((b) => b.toJson()).toList(),
    'close': close.toJson(),
    'theme': theme.toJson(),
    if (autoDismissSec != null) 'autoDismissSec': autoDismissSec,
    if (mergeTags != null) 'mergeTags': mergeTags,
    if (delivery != null) 'delivery': delivery!.toJson(),
    if (fullscreenBackground != null) 'fullscreenBackground': fullscreenBackground!.name,
    if (mediaPlacement != null) 'mediaPlacement': mediaPlacement!.name,
    if (overlay != null) 'overlay': overlay!.toJson(),
    if (showTextAndButtons != null) 'showTextAndButtons': showTextAndButtons,
    if (contentTextRequired != null) 'contentTextRequired': contentTextRequired,
    'contentLevel': contentLevel.value,
    if (webLayout != null) 'webLayout': webLayout!.name,
    if (webSize != null) 'webSize': webSize!.name,
    if (webContentLevel != null) 'webContentLevel': webContentLevel,
    if (webImage != null) 'webImage': webImage!.toJson(),
  };
}
