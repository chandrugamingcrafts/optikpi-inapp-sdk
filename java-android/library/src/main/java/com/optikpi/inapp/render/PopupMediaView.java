package com.optikpi.inapp.render;

import android.content.Context;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import androidx.annotation.Nullable;
import com.optikpi.inapp.model.PopupImage;
import com.optikpi.inapp.model.PopupVideo;

/**
 * Full-bleed still image (including animated GIF), or looping muted video with still fallback on
 * error.
 */
public final class PopupMediaView extends FrameLayout {
  private final PopupVideo video;
  private final PopupImage image;
  private final PopupImageLoader images;
  private final int placeholderArgb;
  private boolean videoFailed;
  private PopupVideoPlayerView playerView;
  private final ImageView imageView;
  @Nullable private Runnable hidePosterAfterFirstFrame;

  public PopupMediaView(
      Context context,
      @Nullable PopupVideo video,
      @Nullable PopupImage image,
      @Nullable PopupImageLoader images,
      int placeholderArgb) {
    super(context);
    this.video = video;
    this.image = image;
    this.images = images;
    this.placeholderArgb = placeholderArgb;
    imageView = new ImageView(context);
    imageView.setScaleType(ImageView.ScaleType.CENTER_CROP);
    if (image != null && image.alt != null && !image.alt.isEmpty()) {
      imageView.setContentDescription(image.alt);
    }
    maybeStartVideo();
    addView(imageView, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
    imageView.setZ(1f);
    bindImage(initialStill());
  }

  @Nullable
  private PopupImage initialStill() {
    if (video != null) {
      String poster = null;
      if (video.posterUrl != null
          && !video.posterUrl.isEmpty()
          && !video.posterUrl.startsWith("gradient:")) {
        poster = video.posterUrl;
      } else if (image != null && !image.isGradient()) {
        poster = image.url;
      }
      if (poster != null) {
        String alt = image != null && image.alt != null ? image.alt : "";
        return new PopupImage(poster, alt, null, null);
      }
    }
    return image;
  }

  private void bindImage(@Nullable PopupImage still) {
    if (still == null) {
      imageView.setImageDrawable(null);
      imageView.setBackgroundColor(PopupImageViews.withAlpha(placeholderArgb, 0.08f));
      return;
    }
    PopupImageViews.bind(still, images, placeholderArgb, imageView, 0);
  }

  private void maybeStartVideo() {
    if (video == null || videoFailed) {
      return;
    }
    playerView =
        new PopupVideoPlayerView(
            getContext(),
            video,
            new PopupVideoPlayerView.Listener() {
              @Override
              public void onError() {
                videoFailed = true;
                if (hidePosterAfterFirstFrame != null) {
                  removeCallbacks(hidePosterAfterFirstFrame);
                  hidePosterAfterFirstFrame = null;
                }
                if (playerView != null) {
                  removeView(playerView);
                  playerView = null;
                }
                imageView.setVisibility(VISIBLE);
                if (image != null) {
                  bindImage(image);
                }
              }

              @Override
              public void onFirstFrame() {
                hidePosterAfterFirstFrame =
                    () -> {
                      if (!videoFailed) {
                        imageView.setVisibility(GONE);
                      }
                    };
                postDelayed(hidePosterAfterFirstFrame, 100);
              }
            });
    playerView.setZ(0f);
    addView(playerView, 0, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
    imageView.bringToFront();
  }

  public View getImageView() {
    return imageView;
  }

  @Override
  protected void onDetachedFromWindow() {
    if (hidePosterAfterFirstFrame != null) {
      removeCallbacks(hidePosterAfterFirstFrame);
      hidePosterAfterFirstFrame = null;
    }
    super.onDetachedFromWindow();
  }
}