package com.optikpi.inapp.render;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Shader;
import android.view.View;
import com.optikpi.inapp.model.PopupOverlay;
import com.optikpi.inapp.model.PopupEnums.PopupOverlayMode;

/** Draws a {@link PopupOverlay} at effective opacity, ignoring touches. */
public final class PopupOverlayLayerView extends View {
  private final PopupOverlay overlay;
  private final double fallbackOpacity;
  private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

  public PopupOverlayLayerView(Context context, PopupOverlay overlay, double fallbackOpacity) {
    super(context);
    this.overlay = overlay;
    this.fallbackOpacity = fallbackOpacity;
    setClickable(false);
  }

  @Override
  protected void onDraw(Canvas canvas) {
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
    if (overlay.mode == PopupOverlayMode.gradient) {
      paint.setAlpha(Math.round(opacity * 255f));
      double radians = overlay.angle * Math.PI / 180.0;
      double dx = Math.sin(radians);
      double dy = -Math.cos(radians);
      double extent = width * Math.abs(dx) + height * Math.abs(dy);
      float ax = width > 0 ? (float) (extent * dx / width) : (float) dx;
      float ay = height > 0 ? (float) (extent * dy / height) : (float) dy;
      int end = overlay.endColor != null ? overlay.endColor : 0;
      paint.setShader(
          new LinearGradient(
              width * (0.5f - ax * 0.5f),
              height * (0.5f - ay * 0.5f),
              width * (0.5f + ax * 0.5f),
              height * (0.5f + ay * 0.5f),
              overlay.color,
              end,
              Shader.TileMode.CLAMP));
    } else {
      paint.setShader(null);
      paint.setAlpha(255);
      int rgb = overlay.color;
      int colorAlpha = Color.alpha(rgb);
      int combined = Math.round(colorAlpha * opacity);
      paint.setColor(
          Color.argb(
              combined, Color.red(rgb), Color.green(rgb), Color.blue(rgb)));
    }
    canvas.drawRect(0, 0, width, height, paint);
  }
}