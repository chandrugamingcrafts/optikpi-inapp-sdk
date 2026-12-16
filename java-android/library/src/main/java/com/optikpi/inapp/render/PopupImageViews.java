package com.optikpi.inapp.render;

import android.graphics.drawable.AnimatedImageDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.widget.ImageView;
import com.optikpi.inapp.model.PopupImage;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.ImageDecoder;
import java.io.IOException;

/** Fills an {@link ImageView} from {@link PopupImage} and {@link PopupImageLoader}. */
public final class PopupImageViews {
  private PopupImageViews() {}

  public static void bind(
      PopupImage image, PopupImageLoader loader, int placeholderArgb, ImageView view, int cornerRadiusPx) {
    view.setScaleType(ImageView.ScaleType.CENTER_CROP);
    if (image.isGradient()) {
      GradientDrawable gradient =
          new GradientDrawable(GradientDrawable.Orientation.TL_BR, image.gradientColors());
      gradient.setCornerRadius(cornerRadiusPx);
      view.setBackground(gradient);
      view.setImageDrawable(null);
      return;
    }
    view.setBackgroundColor(withAlpha(placeholderArgb, 0.08f));
    Bitmap cached = loader != null ? loader.getCached(image.url) : null;
    if (cached != null) {
      view.setImageBitmap(cached);
      return;
    }
    if (loader != null) {
      loader.loadIntoView(image.url, placeholderArgb, view);
    }
  }

  static int withAlpha(int color, float factor) {
    int alpha = Math.round(Color.alpha(color) * factor);
    return Color.argb(alpha, Color.red(color), Color.green(color), Color.blue(color));
  }

  static boolean isGif(byte[] bytes) {
    return bytes != null
        && bytes.length >= 3
        && bytes[0] == 'G'
        && bytes[1] == 'I'
        && bytes[2] == 'F';
  }

  static void applyBytes(byte[] bytes, ImageView view) {
    if (bytes == null) {
      return;
    }
    if (Build.VERSION.SDK_INT >= 28 && isGif(bytes)) {
      try {
        Drawable drawable = ImageDecoder.decodeDrawable(ImageDecoder.createSource(bytes));
        view.setImageDrawable(drawable);
        if (drawable instanceof AnimatedImageDrawable animated) {
          animated.start();
        }
        return;
      } catch (IOException ignored) {
        // Fall back to a still frame.
      }
    }
    Bitmap bitmap = PopupImageLoader.decodeScaled(bytes, PopupImageLoader.maxDimensionPx());
    if (bitmap != null) {
      view.setImageBitmap(bitmap);
    }
  }
}