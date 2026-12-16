package com.optikpi.inapp.model;

import static com.optikpi.inapp.model.JsonHelpers.map;
import static com.optikpi.inapp.model.JsonHelpers.string;

import org.json.JSONObject;

public final class PopupWebImage {
  public final String url;
  public final String alt;

  public PopupWebImage(String url, String alt) {
    this.url = url;
    this.alt = alt;
  }

  public static PopupWebImage tryParse(Object json) {
    JSONObject map = map(json);
    String url = string(map != null ? map.opt("url") : null);
    if (url != null) {
      url = url.trim();
    }
    if (url == null || url.isEmpty()) {
      return null;
    }
    return new PopupWebImage(url, string(map.opt("alt")));
  }
}