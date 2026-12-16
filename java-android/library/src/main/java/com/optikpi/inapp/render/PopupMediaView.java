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
    addView(imageView, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
    bindImage(posterOrImage());
    maybeStartVideo();
  }

  @Nullable
  private PopupImage posterOrImage() {
    if (image != null) {
      return image;
    }
    if (video != null && video.posterUrl != null && !video.posterUrl.isEmpty()) {
      return new PopupImage(video.posterUrl, null, null, null);
    }
    return null;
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
            () -> {
              videoFailed = true;
              if (playerView != null) {
                removeView(playerView);
                playerView = null;
              }
              if (image != null) {
                bindImage(image);
              }
            });
    addView(playerView, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
  }

  public View getImageView() {
    return imageView;
  }
}