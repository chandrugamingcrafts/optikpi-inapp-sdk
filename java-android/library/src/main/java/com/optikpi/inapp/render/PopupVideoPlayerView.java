package com.optikpi.inapp.render;

import android.content.Context;
import android.widget.FrameLayout;
import androidx.annotation.Nullable;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.PlayerView;
import com.optikpi.inapp.model.PopupVideo;

/** Looping muted MP4 for pop-up backgrounds. Reports errors so callers can fall back to the still image. */
public final class PopupVideoPlayerView extends FrameLayout {
  public interface Listener {
    void onError();

    /** The first video frame was rendered and can replace a poster still. */
    void onFirstFrame();
  }

  private final PopupVideo video;
  private final Listener listener;
  private PlayerView surface;
  private ExoPlayer player;
  private boolean playbackStarted;

  public PopupVideoPlayerView(Context context, PopupVideo video, @Nullable Listener listener) {
    super(context);
    this.video = video;
    this.listener = listener;
    surface = new PlayerView(context);
    surface.setUseController(false);
    surface.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_ZOOM);
    surface.setShutterBackgroundColor(android.graphics.Color.TRANSPARENT);
    surface.setKeepContentOnPlayerReset(true);
    surface.setLayoutParams(
        new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
    addView(surface);
  }

  @Override
  protected void onAttachedToWindow() {
    super.onAttachedToWindow();
    if (playbackStarted) {
      return;
    }
    playbackStarted = true;
    player = new ExoPlayer.Builder(getContext()).build();
    surface.setPlayer(player);
    player.setVolume(0f);
    player.setRepeatMode(
        video.loop ? Player.REPEAT_MODE_ALL : Player.REPEAT_MODE_OFF);
    player.addListener(
        new Player.Listener() {
          @Override
          public void onPlayerError(PlaybackException error) {
            if (listener != null) {
              listener.onError();
            }
          }

          @Override
          public void onRenderedFirstFrame() {
            if (listener != null) {
              listener.onFirstFrame();
            }
          }
        });
    player.setMediaItem(MediaItem.fromUri(video.url));
    player.prepare();
    player.play();
  }

  @Override
  protected void onDetachedFromWindow() {
    if (player != null) {
      player.release();
      player = null;
    }
    if (surface != null) {
      surface.setPlayer(null);
    }
    playbackStarted = false;
    super.onDetachedFromWindow();
  }
}