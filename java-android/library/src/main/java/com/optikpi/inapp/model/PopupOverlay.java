package com.optikpi.inapp.model;

import static com.optikpi.inapp.model.JsonHelpers.map;
import static com.optikpi.inapp.model.JsonHelpers.string;
import static com.optikpi.inapp.model.PopupEnums.PopupOverlayMode;

import org.json.JSONObject;

public final class PopupOverlay {
  public final PopupOverlayMode mode;
  public final int color;
  public final Integer endColor;
  public final double angle;
  public final String css;
  public final Double opacity;

  public PopupOverlay(
      PopupOverlayMode mode,
      int color,
      Integer endColor,
      double angle,
      String css,
      Double opacity) {
    this.mode = mode;
    this.color = color;
    this.endColor = endColor;
    this.angle = angle;
    this.css = css;
    this.opacity = opacity;
  }

  public static PopupOverlay tryParse(Object json) {
    JSONObject map = map(json);
    if (map == null) {
      return null;
    }
    PopupOverlayMode mode = PopupEnums.enumByName(PopupOverlayMode.class, map.opt("mode"));
    Integer color = PopupOverlayColor.parse(map.opt("color"));
    if (mode == null || color == null) {
      return null;
    }
    Object angleRaw = map.opt("angle");
    double angle =
        angleRaw instanceof Number n && Double.isFinite(n.doubleValue()) ? n.doubleValue() : 180.0;
    Object opacityRaw = map.opt("opacity");
    Double opacity = null;
    if (opacityRaw instanceof Number n && Double.isFinite(n.doubleValue())) {
      opacity = Math.max(0.0, Math.min(1.0, n.doubleValue()));
    }
    return new PopupOverlay(
        mode,
        color,
        PopupOverlayColor.parse(map.opt("endColor")),
        angle,
        string(map.opt("css")),
        opacity);
  }
}