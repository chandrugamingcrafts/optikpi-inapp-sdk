package com.optikpi.inapp.render;

import android.graphics.Bitmap;
import android.content.res.Resources;
import android.graphics.BitmapFactory;
import android.graphics.drawable.AnimatedImageDrawable;
import android.graphics.drawable.Drawable;
import android.util.DisplayMetrics;
import android.os.Handler;
import android.os.Looper;
import android.widget.ImageView;
import com.optikpi.inapp.InAppLog;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.ResponseBody;
import okio.BufferedSource;

/** Loads a pop-up's image over HTTP(S) into a small bounded in-memory cache. */
public final class PopupImageLoader {
  private static final long TIMEOUT_SEC = 8;

  public interface Listener {
    /** Called on the main thread. {@code bitmap} is null when the image can't be loaded. */
    void onLoaded(Bitmap bitmap);
  }

  private final OkHttpClient client;
  private final ExecutorService executor = Executors.newCachedThreadPool();
  private final Handler main = new Handler(Looper.getMainLooper());
  private final Map<String, Future<Bitmap>> inFlight = new ConcurrentHashMap<>();
  private final Map<String, Future<byte[]>> bytesInFlight = new ConcurrentHashMap<>();
  private final BoundedBytesCache bytesCache = new BoundedBytesCache();
  private final BoundedBitmapCache cache = new BoundedBitmapCache();

  public PopupImageLoader() {
    client = new OkHttpClient.Builder().callTimeout(TIMEOUT_SEC, TimeUnit.SECONDS).build();
  }

  /** The most bytes of image we will download, however large the server says it is. */
  public static final long MAX_DOWNLOAD_BYTES = 5L * 1024 * 1024;

  /**
   * The body's bytes, or null when it is longer than {@link #MAX_DOWNLOAD_BYTES}: a server can
   * send any length (or none, chunked), so the limit is on what is read, not only on the header.
   */
  static byte[] readBounded(ResponseBody body) throws java.io.IOException {
    long declared = body.contentLength();
    if (declared > MAX_DOWNLOAD_BYTES) {
      return null;
    }
    BufferedSource source = body.source();
    if (source.request(MAX_DOWNLOAD_BYTES + 1)) {
      return null;
    }
    return source.readByteArray();
  }

  /** No image is drawn bigger than the screen, so nothing needs more pixels than that. */
  public static int maxDimensionPx() {
    DisplayMetrics metrics = Resources.getSystem().getDisplayMetrics();
    return Math.max(1, Math.max(metrics.widthPixels, metrics.heightPixels));
  }

  /**
   * Decodes [bytes] at the largest power-of-two reduction that still has no side longer than
   * [maxDimension]. The size is read first, so a huge image is never decoded in full.
   */
  static Bitmap decodeScaled(byte[] bytes, int maxDimension) {
    BitmapFactory.Options bounds = new BitmapFactory.Options();
    bounds.inJustDecodeBounds = true;
    BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
      return null;
    }
    int sample = 1;
    while (bounds.outWidth / sample > maxDimension || bounds.outHeight / sample > maxDimension) {
      sample *= 2;
    }
    BitmapFactory.Options options = new BitmapFactory.Options();
    options.inSampleSize = sample;
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
  }

  public Bitmap getCached(String url) {
    return cache.get(url);
  }

  byte[] getCachedBytes(String url) {
    return bytesCache.get(url);
  }

  /** Null for a {@code gradient:} url, which is drawn and never loaded. */
  public Future<Bitmap> load(String url) {
    if (url.startsWith("gradient:")) {
      return null;
    }
    Bitmap cached = cache.get(url);
    if (cached != null) {
      return executor.submit(() -> cached);
    }
    return inFlight.computeIfAbsent(
        url,
        key ->
            executor.submit(
                () -> {
                  try {
                    byte[] bytes = loadBytes(url).get(TIMEOUT_SEC, TimeUnit.SECONDS);
                    if (bytes == null) {
                      return null;
                    }
                    if (PopupImageViews.isGif(bytes)) {
                      return null;
                    }
                    Bitmap bitmap = decodeScaled(bytes, maxDimensionPx());
                    if (bitmap != null) {
                      cache.put(url, bitmap);
                    }
                    return bitmap;
                  } catch (Exception | OutOfMemoryError e) {
                    InAppLog.log("image load failed: " + url);
                    return null;
                  } finally {
                    inFlight.remove(url);
                  }
                }));
  }

  Future<byte[]> loadBytes(String url) {
    if (url.startsWith("gradient:")) {
      return null;
    }
    byte[] cached = bytesCache.get(url);
    if (cached != null) {
      return executor.submit(() -> cached);
    }
    return bytesInFlight.computeIfAbsent(
        url,
        key ->
            executor.submit(
                () -> {
                  try {
                    byte[] bytes = downloadBytes(url);
                    if (bytes != null) {
                      bytesCache.put(url, bytes);
                    }
                    return bytes;
                  } catch (Exception e) {
                    InAppLog.log("image load failed: " + url);
                    return null;
                  } finally {
                    bytesInFlight.remove(url);
                  }
                }));
  }

  /** Loads [url] and reports on the main thread, for a view drawn before its image arrived. */
  public void loadAsync(String url, Listener listener) {
    Future<Bitmap> future = load(url);
    if (future == null) {
      return;
    }
    executor.execute(
        () -> {
          Bitmap bitmap = null;
          try {
            bitmap = future.get(TIMEOUT_SEC, TimeUnit.SECONDS);
          } catch (Exception e) {
            InAppLog.log("image still loading after " + TIMEOUT_SEC + " s: " + url);
          }
          Bitmap result = bitmap;
          main.post(() -> listener.onLoaded(result));
        });
  }

  /** Decodes GIFs as animated drawables when supported, otherwise a scaled bitmap. */
  public void loadIntoView(String url, int placeholderArgb, ImageView view) {
    if (url.startsWith("gradient:")) {
      return;
    }
    Bitmap cached = cache.get(url);
    if (cached != null) {
      view.setImageBitmap(cached);
      return;
    }
    byte[] cachedBytes = bytesCache.get(url);
    if (cachedBytes != null) {
      decodeAndApplyToView(url, cachedBytes, view);
      return;
    }
    Future<byte[]> bytesFuture = bytesInFlight.get(url);
    Future<Bitmap> bitmapFuture = inFlight.get(url);
    executor.execute(
        () -> {
          byte[] bytes = null;
          try {
            if (bytesFuture != null) {
              bytes = bytesFuture.get(TIMEOUT_SEC, TimeUnit.SECONDS);
            } else if (bitmapFuture != null) {
              bitmapFuture.get(TIMEOUT_SEC, TimeUnit.SECONDS);
              bytes = bytesCache.get(url);
              Bitmap bitmap = cache.get(url);
              if (bitmap != null) {
                main.post(() -> view.setImageBitmap(bitmap));
                return;
              }
            }
            if (bytes == null) {
              bytes = loadBytes(url).get(TIMEOUT_SEC, TimeUnit.SECONDS);
            }
          } catch (Exception e) {
            InAppLog.log("image still loading after " + TIMEOUT_SEC + " s: " + url);
            return;
          }
          byte[] result = bytes;
          if (result == null) {
            return;
          }
          DecodedStill decoded = decodeStill(url, result);
          main.post(() -> applyDecoded(view, decoded));
        });
  }

  void decodeAndApplyToView(String url, byte[] bytes, ImageView view) {
    executor.execute(
        () -> {
          DecodedStill decoded = decodeStill(url, bytes);
          main.post(() -> applyDecoded(view, decoded));
        });
  }

  private DecodedStill decodeStill(String url, byte[] bytes) {
    try {
      if (PopupImageViews.isGif(bytes)) {
        Drawable drawable = PopupImageViews.decodeGifDrawable(bytes);
        return DecodedStill.drawable(drawable);
      }
      Bitmap bitmap = decodeScaled(bytes, maxDimensionPx());
      if (bitmap != null) {
        cache.put(url, bitmap);
        return DecodedStill.bitmap(bitmap);
      }
    } catch (Exception | OutOfMemoryError e) {
      InAppLog.log("image decode failed: " + url);
    }
    return DecodedStill.empty();
  }

  private static void applyDecoded(ImageView view, DecodedStill decoded) {
    if (decoded.bitmap != null) {
      view.setImageBitmap(decoded.bitmap);
      return;
    }
    if (decoded.drawable != null) {
      view.setImageDrawable(decoded.drawable);
      if (decoded.drawable instanceof AnimatedImageDrawable animated) {
        animated.start();
      }
    }
  }

  private static final class DecodedStill {
    final Bitmap bitmap;
    final Drawable drawable;

    private DecodedStill(Bitmap bitmap, Drawable drawable) {
      this.bitmap = bitmap;
      this.drawable = drawable;
    }

    static DecodedStill bitmap(Bitmap bitmap) {
      return new DecodedStill(bitmap, null);
    }

    static DecodedStill drawable(Drawable drawable) {
      return new DecodedStill(null, drawable);
    }

    static DecodedStill empty() {
      return new DecodedStill(null, null);
    }
  }

  byte[] downloadBytes(String url) {
    try {
      Request request = new Request.Builder().url(url).get().build();
      try (var response = client.newCall(request).execute()) {
        if (!response.isSuccessful() || response.body() == null) {
          return null;
        }
        return readBounded(response.body());
      }
    } catch (Exception e) {
      InAppLog.log("image load failed: " + url);
      return null;
    }
  }

  public Bitmap awaitLoad(String url, long timeoutMs) {
    if (url.startsWith("gradient:")) {
      return null;
    }
    Future<byte[]> bytesFuture = loadBytes(url);
    if (bytesFuture == null) {
      return null;
    }
    try {
      byte[] bytes = bytesFuture.get(timeoutMs, TimeUnit.MILLISECONDS);
      if (bytes == null || PopupImageViews.isGif(bytes)) {
        return null;
      }
      Bitmap cached = cache.get(url);
      if (cached != null) {
        return cached;
      }
      Bitmap bitmap = decodeScaled(bytes, maxDimensionPx());
      if (bitmap != null) {
        cache.put(url, bitmap);
      }
      return bitmap;
    } catch (Exception e) {
      InAppLog.log("image still loading after " + (timeoutMs / 1000) + " s: " + url);
      return null;
    }
  }
}