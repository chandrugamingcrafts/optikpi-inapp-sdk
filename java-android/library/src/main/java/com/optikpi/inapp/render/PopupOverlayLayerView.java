package com.optikpi.inapp.render;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Shader;
import android.graphics.drawable.ColorDrawable;
import android.view.View;
import com.optikpi.inapp.model.PopupEnums.PopupOverlayMode;
import com.optikpi.inapp.model.PopupOverlay;
import com.optikpi.inapp.model.PopupOverlayColor;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Draws a {@link PopupOverlay} at effective opacity, ignoring touches.
 *
 * <p>Prefers {@code overlay.css} (what the Next.js editor writes) over structured {@code color} /
 * {@code endColor}, matching Flutter {@code PopupOverlayLayer}. Solid fills use a background
 * drawable so they still paint when the view would otherwise skip {@link #onDraw}.
 */
public final class PopupOverlayLayerView extends View {
  private static final Pattern ANGLE_PATTERN =
      Pattern.compile("(-?\\d+(?:\\.\\d+)?)deg", Pattern.CASE_INSENSITIVE);
  private static final Pattern CSS_COLOR_PATTERN =
      Pattern.compile(
          "rgba?\\([^)]+\\)|#[0-9a-fA-F]{3,8}|\\btransparent\\b", Pattern.CASE_INSENSITIVE);

  private final PopupOverlay overlay;
  private final double fallbackOpacity;
  private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
  private final ResolvedOverlay resolved;
  private final boolean drawGradientInOnDraw;

  public PopupOverlayLayerView(Context context, PopupOverlay overlay, double fallbackOpacity) {
    super(context);
    this.overlay = overlay;
    this.fallbackOpacity = fallbackOpacity;
    setClickable(false);
    // Custom onDraw is used for gradients; View defaults can skip drawing without this.
    setWillNotDraw(false);

    float opacity =
        (float)
            Math.max(
                0.0,
                Math.min(1.0, overlay.opacity != null ? overlay.opacity : fallbackOpacity));
    resolved = resolveOverlay(overlay);
    if (resolved.mode == PopupOverlayMode.gradient && resolved.colors.length >= 2) {
      drawGradientInOnDraw = true;
      setBackground(null);
    } else {
      // Solid: paint via background so the tint is visible even if onDraw is skipped.
      drawGradientInOnDraw = false;
      int rgb = resolved.colors[0];
      int combined = Math.round(Color.alpha(rgb) * opacity);
      setBackground(
          new ColorDrawable(
              Color.argb(combined, Color.red(rgb), Color.green(rgb), Color.blue(rgb))));
    }
  }

  private static final class ResolvedOverlay {
    final PopupOverlayMode mode;
    final int[] colors;
    final double angle;

    ResolvedOverlay(PopupOverlayMode mode, int[] colors, double angle) {
      this.mode = mode;
      this.colors = colors;
      this.angle = angle;
    }
  }

  private static ResolvedOverlay resolveOverlay(PopupOverlay overlay) {
    if (overlay.css != null) {
      String css = overlay.css.trim();
      if (!css.isEmpty()) {
        if (css.toLowerCase(Locale.ROOT).contains("gradient")) {
          List<Integer> parsedColors = new ArrayList<>();
          Matcher colorMatcher = CSS_COLOR_PATTERN.matcher(css);
          while (colorMatcher.find()) {
            Integer parsed = PopupOverlayColor.parse(colorMatcher.group());
            if (parsed != null) {
              parsedColors.add(parsed);
            }
          }
          if (parsedColors.size() >= 2) {
            int[] arr = new int[parsedColors.size()];
            for (int i = 0; i < parsedColors.size(); i++) {
              arr[i] = parsedColors.get(i);
            }
            double angle = overlay.angle;
            Matcher angleMatcher = ANGLE_PATTERN.matcher(css);
            if (angleMatcher.find()) {
              try {
                angle = Double.parseDouble(angleMatcher.group(1));
              } catch (NumberFormatException ignored) {
                // Keep structured angle.
              }
            }
            return new ResolvedOverlay(PopupOverlayMode.gradient, arr, angle);
          }
        } else {
          Integer parsedSolid = PopupOverlayColor.parse(css);
          if (parsedSolid != null) {
            return new ResolvedOverlay(PopupOverlayMode.solid, new int[] {parsedSolid}, overlay.angle);
          }
        }
      }
    }
    if (overlay.mode == PopupOverlayMode.gradient) {
      int end = overlay.endColor != null ? overlay.endColor : 0;
      return new ResolvedOverlay(
          PopupOverlayMode.gradient, new int[] {overlay.color, end}, overlay.angle);
    }
    return new ResolvedOverlay(PopupOverlayMode.solid, new int[] {overlay.color}, overlay.angle);
  }

  @Override
  protected void onDraw(Canvas canvas) {
    if (!drawGradientInOnDraw) {
      return;
    }
    float opacity =
        (float)
            Math.max(
                0.0,
                Math.min(1.0, overlay.opacity != null ? overlay.opacity : fallbackOpacity));
    int width = getWidth();
    int height = getHeight();
    if (width <= 0 || height <= 0) {
      return;
    }
    paint.setAlpha(Math.round(opacity * 255f));
    double radians = resolved.angle * Math.PI / 180.0;
    double dx = Math.sin(radians);
    double dy = -Math.cos(radians);
    double extent = width * Math.abs(dx) + height * Math.abs(dy);
    float ax = width > 0 ? (float) (extent * dx / width) : (float) dx;
    float ay = height > 0 ? (float) (extent * dy / height) : (float) dy;
    paint.setShader(
        new LinearGradient(
            width * (0.5f - ax * 0.5f),
            height * (0.5f - ay * 0.5f),
            width * (0.5f + ax * 0.5f),
            height * (0.5f + ay * 0.5f),
            resolved.colors,
            null,
            Shader.TileMode.CLAMP));
    canvas.drawRect(0, 0, width, height, paint);
  }
}
