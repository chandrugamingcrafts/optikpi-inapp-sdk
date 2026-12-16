package com.optikpi.inapp.model;

import static com.optikpi.inapp.model.JsonHelpers.map;
import static com.optikpi.inapp.model.JsonHelpers.string;

import org.json.JSONObject;

/** Optional looping muted MP4 background. The still {@code image} is the fallback. */
public final class PopupVideo {
  public final String url;
  public final String posterUrl;
  public final boolean loop;
  public final boolean muted;

  public PopupVideo(String url, String posterUrl, boolean loop, boolean muted) {
    this.url = url;
    this.posterUrl = posterUrl;
    this.loop = loop;
    this.muted = muted;
  }

  public static PopupVideo tryParse(Object json) {
    JSONObject map = map(json);
    String url = string(map != null ? map.opt("url") : null);
    if (url != null) {
      url = url.trim();
    }
    if (url == null || url.isEmpty()) {
      return null;
    }
    String poster = string(map.opt("posterUrl"));
    if (poster != null) {
      poster = poster.trim();
      if (poster.isEmpty()) {
        poster = null;
      }
    }
    boolean loop = !(map.opt("loop") instanceof Boolean b) || b;
    return new PopupVideo(url, poster, loop, true);
  }
}