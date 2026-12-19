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
      if (loader != null) {
        loader.beginBind(view);
      }
      GradientDrawable gradient =
          new GradientDrawable(GradientDrawable.Orientation.TL_BR, image.gradientColors());
      gradient.setCornerRadius(cornerRadiusPx);
      view.setBackground(gradient);
      view.setImageDrawable(null);
      return;
    }
    view.setBackgroundColor(withAlpha(placeholderArgb, 0.08f));
    int bindToken = loader != null ? loader.beginBind(view) : 0;
    Bitmap cached = loader != null ? loader.getCached(image.url) : null;
    if (cached != null) {
      view.setImageBitmap(cached);
      return;
    }
    byte[] cachedBytes = loader != null ? loader.getCachedBytes(image.url) : null;
    if (cachedBytes != null) {
      loader.decodeAndApplyToView(image.url, cachedBytes, view, bindToken);
      return;
    }
    if (loader != null) {
      loader.loadIntoView(image.url, placeholderArgb, view, bindToken);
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

  static Drawable decodeGifDrawable(byte[] bytes) throws IOException {
    if (Build.VERSION.SDK_INT < 28) {
      throw new IOException("GIF drawables need API 28+");
    }
    ImageDecoder.Source source = ImageDecoder.createSource(bytes);
    return ImageDecoder.decodeDrawable(
        source,
        (decoder, info, src) -> {
          int max = PopupImageLoader.maxDimensionPx();
          int w = info.getSize().getWidth();
          int h = info.getSize().getHeight();
          int sample = 1;
          while (w / sample > max || h / sample > max) {
            sample *= 2;
          }
          if (sample > 1) {
            decoder.setTargetSampleSize(sample);
          }
        });
  }

  static void applyBytes(byte[] bytes, ImageView view) {
    if (bytes == null) {
      return;
    }
    if (Build.VERSION.SDK_INT >= 28 && isGif(bytes)) {
      try {
        Drawable drawable = decodeGifDrawable(bytes);
        view.setImageDrawable(drawable);
        if (drawable instanceof AnimatedImageDrawable animated) {
          animated.start();
        }
        return;
      } catch (IOException | OutOfMemoryError ignored) {
        // Fall back to a still frame.
      }
    }
    Bitmap bitmap = PopupImageLoader.decodeScaled(bytes, PopupImageLoader.maxDimensionPx());
    if (bitmap != null) {
      view.setImageBitmap(bitmap);
    }
  }
}