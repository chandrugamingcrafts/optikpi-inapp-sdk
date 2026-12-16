package com.optikpi.inapp.model;

import static com.optikpi.inapp.model.JsonHelpers.map;
import static com.optikpi.inapp.model.JsonHelpers.string;
import static com.optikpi.inapp.model.PopupEnums.PopupWebActionType;

import org.json.JSONObject;

/** Web-only button action. Parsed losslessly; native rendering ignores it. */
public final class PopupWebAction {
  public final PopupWebActionType type;
  public final String value;
  public final Boolean openInNewTab;

  public PopupWebAction(PopupWebActionType type, String value, Boolean openInNewTab) {
    this.type = type;
    this.value = value;
    this.openInNewTab = openInNewTab;
  }

  public static PopupWebAction tryParse(Object json) {
    JSONObject map = map(json);
    PopupWebActionType type = PopupEnums.enumByName(PopupWebActionType.class, map != null ? map.opt("type") : null);
    if (type == null) {
      return null;
    }
    Boolean openInNewTab = map.opt("openInNewTab") instanceof Boolean b ? b : null;
    return new PopupWebAction(type, string(map.opt("value")), openInNewTab);
  }
}