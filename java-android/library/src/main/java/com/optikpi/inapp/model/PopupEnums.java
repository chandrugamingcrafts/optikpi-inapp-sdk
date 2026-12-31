package com.optikpi.inapp.model;

public final class PopupEnums {
  private PopupEnums() {}

  public enum PopupLayout {
    modal,
    fullscreen,
    bottomSheet,
    banner,
    toast,
    imageOnly
  }

  public enum PopupSize {
    sm,
    md,
    lg,
    iab_300x250,
    iab_320x50
  }

  public enum PopupPosition {
    top,
    bottom,
    center,
    topRight,
    bottomRight
  }

  public enum PopupActionType {
    deeplink,
    url,
    dismiss,
    custom
  }

  public enum PopupButtonStyle {
    primary,
    secondary
  }

  public enum PopupClosePosition {
    topRight,
    topLeft
  }

  public enum PopupDeliveryUnit {
    hours,
    days
  }

  public enum PopupFullscreenBackground {
    image,
    video,
    color
  }

  public enum PopupMediaPlacement {
    background,
    modal
  }

  public enum PopupOverlayMode {
    solid,
    gradient
  }

  public enum PopupContentLevel {
    level1(1),
    level2(2),
    level3(3),
    level4(4);

    public final int value;

    PopupContentLevel(int value) {
      this.value = value;
    }

    public static PopupContentLevel tryParse(Object raw) {
      if (!(raw instanceof Number n) || !Double.isFinite(n.doubleValue())) {
        return null;
      }
      int level = n.intValue();
      for (PopupContentLevel candidate : values()) {
        if (candidate.value == level) {
          return candidate;
        }
      }
      return null;
    }
  }

  public enum PopupWebLayout {
    modal,
    imageOnly
  }

  public enum PopupWebActionType {
    url,
    dismiss
  }

  public static <T extends Enum<T>> T enumByName(Class<T> type, Object name) {
    if (!(name instanceof String)) {
      return null;
    }
    try {
      return Enum.valueOf(type, (String) name);
    } catch (IllegalArgumentException e) {
      return null;
    }
  }
}