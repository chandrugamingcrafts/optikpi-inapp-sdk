package com.optikpi.inapp.model;

import android.graphics.Color;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** CSS colours for {@link PopupOverlay}: hex, transparent, rgb and rgba. */
public final class PopupOverlayColor {
  private static final Pattern RGBA =
      Pattern.compile(
          "^rgba?\\(\\s*(\\d{1,3})\\s*,\\s*(\\d{1,3})\\s*,\\s*(\\d{1,3})(?:\\s*,\\s*([0-9]*\\.?[0-9]+))?\\s*\\)$",
          Pattern.CASE_INSENSITIVE);

  private PopupOverlayColor() {}

  public static Integer parse(Object value) {
    Integer hex = PopupColor.parse(value);
    if (hex != null) {
      return hex;
    }
    if (!(value instanceof String raw)) {
      return null;
    }
    String trimmed = raw.trim();
    if (trimmed.equalsIgnoreCase("transparent")) {
      return Color.TRANSPARENT;
    }
    Matcher match = RGBA.matcher(trimmed);
    if (!match.matches()) {
      return null;
    }
    Integer r = parseChannel(match.group(1));
    Integer g = parseChannel(match.group(2));
    Integer b = parseChannel(match.group(3));
    if (r == null || g == null || b == null) {
      return null;
    }
    float alpha = 1f;
    if (match.group(4) != null) {
      try {
        alpha = Float.parseFloat(match.group(4));
      } catch (NumberFormatException e) {
        return null;
      }
    }
    int a = Math.round(Math.max(0f, Math.min(1f, alpha)) * 255f);
    return Color.argb(a, r, g, b);
  }

  private static Integer parseChannel(String group) {
    int value = Integer.parseInt(group);
    if (value < 0 || value > 255) {
      return null;
    }
    return value;
  }
}