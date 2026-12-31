package com.optikpi.inapp.model;

import static com.optikpi.inapp.model.JsonHelpers.list;
import static com.optikpi.inapp.model.JsonHelpers.map;
import static com.optikpi.inapp.model.JsonHelpers.string;
import static com.optikpi.inapp.model.PopupEnums.PopupContentLevel;
import static com.optikpi.inapp.model.PopupEnums.PopupFullscreenBackground;
import static com.optikpi.inapp.model.PopupEnums.PopupLayout;
import static com.optikpi.inapp.model.PopupEnums.PopupMediaPlacement;
import static com.optikpi.inapp.model.PopupEnums.PopupPosition;
import static com.optikpi.inapp.model.PopupEnums.PopupSize;
import static com.optikpi.inapp.model.PopupEnums.PopupWebLayout;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

public final class PopupContent {
  public final int version;
  public final PopupLayout layout;
  public final PopupSize size;
  public final PopupPosition position;
  public final PopupImage image;
  public final PopupVideo video;
  public final String title;
  public final String body;
  public final List<PopupButton> buttons;
  public final PopupClose close;
  public final PopupTheme theme;
  public final Integer autoDismissSec;
  public final List<String> mergeTags;
  public final PopupDelivery delivery;
  public final PopupFullscreenBackground fullscreenBackground;
  public final PopupMediaPlacement mediaPlacement;
  public final PopupOverlay overlay;
  /** When false, title, body and buttons are hidden (media-only modal after imageOnly migration). */
  public final Boolean showTextAndButtons;
  /** Legacy flag; {@code false} hides copy like {@link #showTextAndButtons} when that field is omitted. */
  public final Boolean contentTextRequired;
  public final PopupContentLevel contentLevel;
  public final PopupWebLayout webLayout;
  public final PopupSize webSize;
  public final Integer webContentLevel;
  public final PopupWebImage webImage;

  public PopupContent(
      int version,
      PopupLayout layout,
      PopupSize size,
      PopupPosition position,
      PopupImage image,
      PopupVideo video,
      String title,
      String body,
      List<PopupButton> buttons,
      PopupClose close,
      PopupTheme theme,
      Integer autoDismissSec,
      List<String> mergeTags,
      PopupDelivery delivery,
      PopupFullscreenBackground fullscreenBackground,
      PopupMediaPlacement mediaPlacement,
      PopupOverlay overlay,
      Boolean showTextAndButtons,
      Boolean contentTextRequired,
      PopupContentLevel contentLevel,
      PopupWebLayout webLayout,
      PopupSize webSize,
      Integer webContentLevel,
      PopupWebImage webImage) {
    this.version = version;
    this.layout = layout;
    this.size = size;
    this.position = position;
    this.image = image;
    this.video = video;
    this.title = title;
    this.body = body;
    this.buttons = buttons;
    this.close = close;
    this.theme = theme;
    this.autoDismissSec = autoDismissSec;
    this.mergeTags = mergeTags;
    this.delivery = delivery;
    this.fullscreenBackground = fullscreenBackground;
    this.mediaPlacement = mediaPlacement;
    this.overlay = overlay;
    this.showTextAndButtons = showTextAndButtons;
    this.contentTextRequired = contentTextRequired;
    this.contentLevel = contentLevel;
    this.webLayout = webLayout;
    this.webSize = webSize;
    this.webContentLevel = webContentLevel;
    this.webImage = webImage;
  }

  public PopupLayoutSpec getSpec() {
    return PopupLayoutSpec.ALL.get(layout);
  }

  public boolean hasMedia() {
    return image != null || video != null;
  }

  /** Resolves full-bleed background type on mobile (matches {@code resolveFullscreenBackground}). */
  public PopupFullscreenBackground resolveFullscreenBackground() {
    if (fullscreenBackground != null) {
      return fullscreenBackground;
    }
    if (image != null) {
      return PopupFullscreenBackground.image;
    }
    if (video != null) {
      return PopupFullscreenBackground.video;
    }
    return PopupFullscreenBackground.color;
  }

  /** Same as {@link #resolveFullscreenBackground}; name kept for older call sites. */
  public PopupFullscreenBackground getEffectiveFullscreenBackground() {
    return resolveFullscreenBackground();
  }

  /** True when title, body and buttons render (default on). */
  public boolean resolveShowTextAndButtons() {
    if (showTextAndButtons != null) {
      return showTextAndButtons;
    }
    if (contentTextRequired != null && !contentTextRequired) {
      return false;
    }
    return true;
  }

  /** Image taps without {@code tapAction} still dismiss on imageOnly and media-only full-bleed modals. */
  public boolean isMediaOnlyTapTarget() {
    return layout == PopupLayout.imageOnly
        || (!resolveShowTextAndButtons() && usesDisplayedFullBleedBackgroundMedia());
  }

  public static final class ChannelCoverMedia {
    public final PopupImage image;
    public final PopupVideo video;

    public ChannelCoverMedia(PopupImage image, PopupVideo video) {
      this.image = image;
      this.video = video;
    }
  }

  /** Port of {@code resolveMediaPlacement} in popup.types.ts. */
  public PopupMediaPlacement resolveMediaPlacement() {
    if (mediaPlacement == PopupMediaPlacement.background) {
      return PopupMediaPlacement.background;
    }
    if (mediaPlacement == PopupMediaPlacement.modal) {
      return PopupMediaPlacement.modal;
    }
    if ((layout == PopupLayout.fullscreen || layout == PopupLayout.modal)
        && fullscreenBackground == null
        && overlay == null) {
      return PopupMediaPlacement.modal;
    }
    return PopupMediaPlacement.background;
  }

  /** Card-band media for modal/fullscreen before full-bleed backgrounds. */
  public boolean usesLegacyStackedPopup() {
    return (layout == PopupLayout.fullscreen || layout == PopupLayout.modal)
        && resolveMediaPlacement() == PopupMediaPlacement.modal;
  }

  /** Full-bleed media behind copy on native mobile (matches PopupRenderer). */
  public boolean usesDisplayedFullBleedBackgroundMedia() {
    // IAB 300×250 modal is text-only on native (no full-background or stacked-band media).
    if (layout == PopupLayout.modal && size == PopupSize.iab_300x250) {
      return false;
    }
    if (usesLegacyStackedPopup()) {
      return false;
    }
    if (resolveMediaPlacement() != PopupMediaPlacement.background) {
      return false;
    }
    PopupFullscreenBackground backgroundType = resolveFullscreenBackground();
    if (backgroundType == PopupFullscreenBackground.color) {
      return false;
    }
    if (layout == PopupLayout.fullscreen) {
      return hasDeliverableBackgroundAsset(backgroundType);
    }
    if (fullscreenBackground != null) {
      return hasDeliverableBackgroundAsset(backgroundType);
    }
    return image != null || video != null;
  }

  private boolean hasDeliverableBackgroundAsset(PopupFullscreenBackground type) {
    return switch (type) {
      case color -> false;
      case video -> video != null;
      case image -> image != null;
    };
  }

  private boolean usesLegacyImageModeFullBleedVideo() {
    if (fullscreenBackground == PopupFullscreenBackground.video
        || fullscreenBackground == PopupFullscreenBackground.color) {
      return false;
    }
    if (video == null) {
      return false;
    }
    if (fullscreenBackground == PopupFullscreenBackground.image) {
      return true;
    }
    return resolveFullscreenBackground() == PopupFullscreenBackground.image;
  }

  /** Image and video for full-bleed cover rendering ({@code resolveChannelFullBleedCoverMedia} mobile). */
  public ChannelCoverMedia resolveChannelFullBleedCoverMedia() {
    PopupFullscreenBackground backgroundType = resolveFullscreenBackground();
    if (backgroundType == PopupFullscreenBackground.color) {
      return new ChannelCoverMedia(null, null);
    }
    if (backgroundType == PopupFullscreenBackground.image) {
      if (usesLegacyImageModeFullBleedVideo()) {
        return videoFullBleedCoverMedia(video);
      }
      return new ChannelCoverMedia(image, null);
    }
    if (video == null) {
      return new ChannelCoverMedia(null, null);
    }
    return videoFullBleedCoverMedia(video);
  }

  private ChannelCoverMedia videoFullBleedCoverMedia(PopupVideo backgroundVideo) {
    PopupImage still = image;
    PopupImage posterImage = still;
    if (backgroundVideo.posterUrl != null && !backgroundVideo.posterUrl.startsWith("gradient:")) {
      String alt = still != null && still.alt != null ? still.alt : "";
      posterImage = new PopupImage(backgroundVideo.posterUrl, alt, still != null ? still.tapAction : null, still != null ? still.webTapAction : null);
    }
    return new ChannelCoverMedia(posterImage, backgroundVideo);
  }

  public boolean hasMediaBackground() {
    return usesDisplayedFullBleedBackgroundMedia();
  }

  /** Large mobile modal: levels 1–3; level 4 maps to bottom (3). */
  public static int normalizeMobileModalContentLevelValue(int raw) {
    if (raw == 1 || raw == 2) {
      return raw;
    }
    if (raw == 3 || raw == 4) {
      return 3;
    }
    return 2;
  }

  /** Modal content level for mobile full-bleed modals. */
  public PopupContentLevel resolveMobileModalContentLevel() {
    if (size == PopupSize.lg) {
      int normalized = normalizeMobileModalContentLevelValue(contentLevel.value);
      for (PopupContentLevel level : PopupContentLevel.values()) {
        if (level.value == normalized) {
          return level;
        }
      }
    }
    if (contentLevel.value >= 1 && contentLevel.value <= 4) {
      return contentLevel;
    }
    return PopupContentLevel.level4;
  }

  /** Whether the overlay will build a {@code PopupMediaView} for this payload's video. */
  public boolean rendersVideoMedia() {
    if (video == null) {
      return false;
    }
    if (layout == PopupLayout.imageOnly) {
      return true;
    }
    switch (layout) {
      case fullscreen:
      case modal:
        if (size == PopupSize.iab_300x250) {
          return false;
        }
        if (usesDisplayedFullBleedBackgroundMedia()) {
          return true;
        }
        if (usesLegacyStackedPopup()) {
          return true;
        }
        // Stacked card-band media (e.g. fullscreenBackground: color) still uses PopupMediaView.
        return hasMedia();
      default:
        return false;
    }
  }

  public String getEffectiveVideoPosterUrl() {
    if (video != null && video.posterUrl != null && !video.posterUrl.isEmpty()) {
      return video.posterUrl;
    }
    if (image != null && !image.isGradient()) {
      return image.url;
    }
    return null;
  }

  public static PopupContent tryParse(Object json) {
    JSONObject map = map(json);
    if (map == null) {
      return null;
    }
    if (map.has("version")) {
      Object versionRaw = map.opt("version");
      if (!isExactlyOne(versionRaw)) {
        return null;
      }
    }
    PopupLayout layout = PopupEnums.enumByName(PopupLayout.class, map.opt("layout"));
    if (layout == null) {
      return null;
    }
    PopupLayoutSpec spec = PopupLayoutSpec.ALL.get(layout);
    PopupSize size = PopupEnums.enumByName(PopupSize.class, map.opt("size"));
    PopupPosition position = PopupEnums.enumByName(PopupPosition.class, map.opt("position"));

    PopupImage image = PopupImage.tryParse(map.opt("image"));
    PopupVideo video = PopupVideo.tryParse(map.opt("video"));

    List<PopupButton> buttons = new ArrayList<>();
    JSONArray buttonList = list(map.opt("buttons"));
    if (buttonList != null) {
      for (int i = 0; i < buttonList.length() && buttons.size() < spec.maxButtons; i++) {
        PopupButton button = PopupButton.tryParse(buttonList.opt(i), i);
        if (button != null) {
          buttons.add(button);
        }
      }
    }
    buttons = Collections.unmodifiableList(buttons);

    Integer autoDismissSec = null;
    if (spec.autoDismiss) {
      Object autoDismiss = map.opt("autoDismissSec");
      if (autoDismiss instanceof Number n && Double.isFinite(n.doubleValue()) && n.doubleValue() > 0) {
        autoDismissSec = (int) Math.ceil(n.doubleValue());
      }
    }

    List<String> mergeTags = null;
    Object mergeRaw = map.opt("mergeTags");
    if (mergeRaw instanceof JSONArray arr) {
      List<String> tags = new ArrayList<>();
      for (int i = 0; i < arr.length(); i++) {
        Object item = arr.opt(i);
        if (item instanceof String s) {
          tags.add(s);
        }
      }
      mergeTags = Collections.unmodifiableList(tags);
    }

    PopupSize resolvedSize =
        size != null && spec.sizes.contains(size) ? size : spec.sizes.get(0);
    PopupPosition resolvedPosition = null;
    if (spec.positions != null) {
      if (position != null && spec.positions.contains(position)) {
        resolvedPosition = position;
      } else {
        resolvedPosition = spec.positions.get(0);
      }
    }

    PopupFullscreenBackground explicitBackground =
        PopupEnums.enumByName(PopupFullscreenBackground.class, map.opt("fullscreenBackground"));
    PopupMediaPlacement explicitPlacement =
        PopupEnums.enumByName(PopupMediaPlacement.class, map.opt("mediaPlacement"));

    Integer webContentLevel = null;
    Object webContentLevelRaw = map.opt("webContentLevel");
    if (webContentLevelRaw instanceof Number n && Double.isFinite(n.doubleValue())) {
      int level = n.intValue();
      if (n.doubleValue() == level && level >= 1 && level <= 3) {
        webContentLevel = level;
      }
    }

    PopupContentLevel parsedLevel = PopupContentLevel.tryParse(map.opt("contentLevel"));
    if (parsedLevel == null) {
      parsedLevel = PopupContentLevel.level4;
    }

    PopupOverlay overlay = PopupOverlay.tryParse(map.opt("overlay"));
    PopupFullscreenBackground fullscreenBackground =
        normalizeFullscreenBackgroundForDelivery(
            layout, explicitBackground, explicitPlacement, overlay, image, video);
    Boolean showTextAndButtons =
        map.opt("showTextAndButtons") instanceof Boolean b ? b : null;
    Boolean contentTextRequired =
        map.opt("contentTextRequired") instanceof Boolean b ? b : null;

    return new PopupContent(
        1,
        layout,
        resolvedSize,
        resolvedPosition,
        image,
        video,
        spec.hasText ? string(map.opt("title")) : null,
        spec.hasText ? string(map.opt("body")) : null,
        buttons,
        PopupClose.parse(map.opt("close")),
        PopupTheme.parse(map.opt("theme")),
        autoDismissSec,
        mergeTags,
        PopupDelivery.tryParse(map.opt("delivery")),
        fullscreenBackground,
        explicitPlacement,
        overlay,
        showTextAndButtons,
        contentTextRequired,
        parsedLevel,
        PopupEnums.enumByName(PopupWebLayout.class, map.opt("webLayout")),
        PopupEnums.enumByName(PopupSize.class, map.opt("webSize")),
        webContentLevel,
        PopupWebImage.tryParse(map.opt("webImage")));
  }

  /**
   * Matches {@code ensureFullBleedBackgroundUsesMedia} in popup.types.ts: a stale {@code color}
   * flag must not hide media when placement is full-background.
   */
  private static PopupFullscreenBackground normalizeFullscreenBackgroundForDelivery(
      PopupLayout layout,
      PopupFullscreenBackground explicit,
      PopupMediaPlacement placement,
      PopupOverlay overlay,
      PopupImage image,
      PopupVideo video) {
    if (layout != PopupLayout.modal) {
      return explicit;
    }
    boolean hasMedia = image != null || video != null;
    if (!hasMedia || explicit != PopupFullscreenBackground.color) {
      return explicit;
    }
    if (placement != PopupMediaPlacement.background && overlay == null) {
      return explicit;
    }
    return null;
  }

  static boolean isExactlyOne(Object value) {
    if (value instanceof BigDecimal d) {
      return d.compareTo(BigDecimal.ONE) == 0;
    }
    if (value instanceof BigInteger i) {
      return i.equals(BigInteger.ONE);
    }
    if (value instanceof Double || value instanceof Float) {
      return ((Number) value).doubleValue() == 1.0;
    }
    if (value instanceof Long || value instanceof Integer || value instanceof Short
        || value instanceof Byte) {
      return ((Number) value).longValue() == 1L;
    }
    return false;
  }

  public boolean drawsImage() {
    if (image == null) {
      return false;
    }
    switch (layout) {
      case modal:
        if (size == PopupSize.iab_300x250) {
          return false;
        }
        return true;
      case bottomSheet:
        return size != PopupSize.sm;
      case toast:
        return size == PopupSize.md;
      default:
        return true;
    }
  }
}