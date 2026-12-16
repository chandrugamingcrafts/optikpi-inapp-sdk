package com.optikpi.inapp.model;

import static com.optikpi.inapp.model.JsonHelpers.map;
import static com.optikpi.inapp.model.JsonHelpers.string;

import org.json.JSONObject;

public final class PopupWebTapAction {
  public final String value;
  public final Boolean openInNewTab;

  public PopupWebTapAction(String value, Boolean openInNewTab) {
    this.value = value;
    this.openInNewTab = openInNewTab;
  }

  public static PopupWebTapAction tryParse(Object json) {
    JSONObject map = map(json);
    if (map == null || !"url".equals(map.opt("type"))) {
      return null;
    }
    Boolean openInNewTab = map.opt("openInNewTab") instanceof Boolean b ? b : null;
    return new PopupWebTapAction(string(map.opt("value")), openInNewTab);
  }
}