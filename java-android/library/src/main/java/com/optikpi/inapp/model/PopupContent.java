package com.optikpi.inapp.model;

import static com.optikpi.inapp.model.JsonHelpers.list;
import static com.optikpi.inapp.model.JsonHelpers.map;
import static com.optikpi.inapp.model.JsonHelpers.string;
import static com.optikpi.inapp.model.PopupEnums.PopupContentLevel;
import static com.optikpi.inapp.model.PopupEnums.PopupFullscreenBackground;
import static com.optikpi.inapp.model.PopupEnums.PopupLayout;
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
  public final PopupOverlay overlay;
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
      PopupOverlay overlay,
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
    this.overlay = overlay;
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

  public PopupFullscreenBackground getEffectiveFullscreenBackground() {
    if (fullscreenBackground != null) {
      return fullscreenBackground;
    }
    return hasMedia() ? PopupFullscreenBackground.image : PopupFullscreenBackground.color;
  }

  public boolean hasMediaBackground() {
    return getEffectiveFullscreenBackground() == PopupFullscreenBackground.image && hasMedia();
  }

  /** Whether the overlay will build a {@code PopupMediaView} for this payload's video. */
  public boolean rendersVideoMedia() {
    if (video == null) {
      return false;
    }
    if (layout == PopupLayout.imageOnly) {
      return true;
    }
    if (!hasMediaBackground()) {
      return false;
    }
    switch (layout) {
      case fullscreen:
        return true;
      case modal:
        return size != PopupSize.iab_300x250;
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
    PopupFullscreenBackground resolvedBackground =
        explicitBackground != null
            ? explicitBackground
            : (hasMedia(image, video)
                ? PopupFullscreenBackground.image
                : PopupFullscreenBackground.color);

    Integer webContentLevel = null;
    Object webContentLevelRaw = map.opt("webContentLevel");
    if (webContentLevelRaw instanceof Number n && Double.isFinite(n.doubleValue())) {
      int level = n.intValue();
      if (level == 1 || level == 2) {
        webContentLevel = level;
      }
    }

    PopupContentLevel parsedLevel = PopupContentLevel.tryParse(map.opt("contentLevel"));
    if (parsedLevel == null) {
      parsedLevel = PopupContentLevel.level4;
    }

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
        resolvedBackground,
        PopupOverlay.tryParse(map.opt("overlay")),
        parsedLevel,
        PopupEnums.enumByName(PopupWebLayout.class, map.opt("webLayout")),
        PopupEnums.enumByName(PopupSize.class, map.opt("webSize")),
        webContentLevel,
        PopupWebImage.tryParse(map.opt("webImage")));
  }

  private static boolean hasMedia(PopupImage image, PopupVideo video) {
    return image != null || video != null;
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
        return size != PopupSize.iab_300x250;
      case bottomSheet:
        return size != PopupSize.sm;
      case toast:
        return size == PopupSize.md;
      default:
        return true;
    }
  }
}