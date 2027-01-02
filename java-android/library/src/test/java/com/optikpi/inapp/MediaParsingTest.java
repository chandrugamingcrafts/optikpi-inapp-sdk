package com.optikpi.inapp;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.optikpi.inapp.model.PopupContent;
import com.optikpi.inapp.model.PopupEnums.PopupContentLevel;
import com.optikpi.inapp.model.PopupEnums.PopupFullscreenBackground;
import com.optikpi.inapp.model.PopupEnums.PopupMediaPlacement;
import com.optikpi.inapp.model.PopupEnums.PopupOverlayMode;
import com.optikpi.inapp.model.PopupEnums.PopupSize;
import com.optikpi.inapp.model.PopupEnums.PopupWebActionType;
import com.optikpi.inapp.model.PopupEnums.PopupWebLayout;
import com.optikpi.inapp.support.ContractFixtures;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;

@RunWith(RobolectricTestRunner.class)
public class MediaParsingTest {
  @Test
  public void modalVideoFixture() throws Exception {
    JSONObject json = ContractFixtures.readObject("media-layouts/modal-video.json");
    PopupContent content = PopupContent.tryParse(json);
    assertNotNull(content);
    assertEquals(PopupSize.lg, content.size);
    assertTrue(content.hasMediaBackground());
    assertEquals(PopupFullscreenBackground.image, content.fullscreenBackground);
    assertEquals(PopupContentLevel.level4, content.contentLevel);
    assertNotNull(content.video);
    assertTrue(content.video.url.contains("popup-fullscreen-sample.mp4"));
    assertTrue(content.video.loop);
    assertTrue(content.video.muted);
    assertEquals(content.image.url, content.getEffectiveVideoPosterUrl());
    assertNotNull(content.overlay);
    assertEquals(PopupOverlayMode.solid, content.overlay.mode);
    assertEquals(0x00000000, (int) content.overlay.color);
    assertEquals(0xCC000000, (int) content.overlay.endColor);
    assertEquals(180.0, content.overlay.angle, 0.01);
    assertEquals("rgba(164, 114, 192, 0.84)", content.overlay.css);
    assertEquals(0.1, content.overlay.opacity, 0.01);
    assertEquals(PopupWebLayout.modal, content.webLayout);
    assertEquals(PopupSize.md, content.webSize);
    assertEquals(Integer.valueOf(2), content.webContentLevel);
  }

  @Test
  public void fullscreenGifFixture() throws Exception {
    JSONObject json = ContractFixtures.readObject("media-layouts/fullscreen-gif.json");
    PopupContent content = PopupContent.tryParse(json);
    assertNotNull(content);
    assertTrue(content.hasMediaBackground());
    assertNull(content.video);
    assertTrue(content.image.url.contains("popup-animated-sample.gif"));
    assertEquals(PopupContentLevel.level4, content.contentLevel);
    assertNotNull(content.webImage);
    assertEquals(2, content.buttons.size());
    assertEquals(PopupWebActionType.url, content.buttons.get(0).webAction.type);
    assertEquals(Boolean.TRUE, content.buttons.get(0).webAction.openInNewTab);
    assertEquals(Boolean.FALSE, content.buttons.get(1).webAction.openInNewTab);
  }

  @Test
  public void mediaPlacementPreservesLegacyCreatives() throws Exception {
    PopupContent legacyModal =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "image": { "url": "https://cdn.example/a.png" }
                }
                """));
    assertNotNull(legacyModal);
    assertNull(legacyModal.mediaPlacement);
    assertEquals(PopupMediaPlacement.modal, legacyModal.resolveMediaPlacement());
    assertTrue(legacyModal.usesLegacyStackedPopup());
    assertFalse(legacyModal.usesDisplayedFullBleedBackgroundMedia());

    PopupContent fullBleed =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "mediaPlacement": "background",
                  "image": { "url": "https://cdn.example/a.png" },
                  "overlay": { "mode": "solid", "color": "#000000" }
                }
                """));
    assertTrue(fullBleed.usesDisplayedFullBleedBackgroundMedia());

    PopupContent iabBackground =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "size": "iab_300x250",
                  "mediaPlacement": "background",
                  "fullscreenBackground": "color",
                  "image": { "url": "https://cdn.example/a.png" }
                }
                """));
    assertEquals(PopupFullscreenBackground.color, iabBackground.fullscreenBackground);
    assertFalse(iabBackground.usesDisplayedFullBleedBackgroundMedia());
    assertFalse(iabBackground.drawsImage());
    assertFalse(iabBackground.rendersVideoMedia());

    PopupContent colorBackgroundModal =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "size": "md",
                  "mediaPlacement": "background",
                  "fullscreenBackground": "color",
                  "image": { "url": "https://cdn.example/a.png" },
                  "overlay": { "mode": "solid", "color": "#000000" }
                }
                """));
    assertNotNull(colorBackgroundModal);
    assertEquals(PopupFullscreenBackground.color, colorBackgroundModal.fullscreenBackground);
    assertFalse(colorBackgroundModal.usesDisplayedFullBleedBackgroundMedia());
  }

  @Test
  public void fullscreenBackgroundVideoAndMediaOnlyFlags() throws Exception {
    PopupContent videoBackground =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "mediaPlacement": "background",
                  "fullscreenBackground": "video",
                  "video": { "url": "https://cdn.example/clip.mp4" },
                  "overlay": { "mode": "solid", "color": "#000000" }
                }
                """));
    assertNotNull(videoBackground);
    assertEquals(PopupFullscreenBackground.video, videoBackground.resolveFullscreenBackground());
    assertTrue(videoBackground.usesDisplayedFullBleedBackgroundMedia());
    assertEquals(
        "https://cdn.example/clip.mp4",
        videoBackground.resolveChannelFullBleedCoverMedia().video.url);

    PopupContent legacyVideoOnly =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "fullscreen",
                  "fullscreenBackground": "image",
                  "video": { "url": "https://cdn.example/legacy-bg.mp4" }
                }
                """));
    assertNotNull(legacyVideoOnly);
    assertTrue(legacyVideoOnly.usesDisplayedFullBleedBackgroundMedia());
    assertEquals(
        "https://cdn.example/legacy-bg.mp4",
        legacyVideoOnly.resolveChannelFullBleedCoverMedia().video.url);
    assertNull(legacyVideoOnly.resolveChannelFullBleedCoverMedia().image);

    PopupContent posterAndStill =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "mediaPlacement": "background",
                  "fullscreenBackground": "video",
                  "image": { "url": "https://cdn.example/still.png" },
                  "video": {
                    "url": "https://cdn.example/clip.mp4",
                    "posterUrl": "https://cdn.example/poster.png"
                  },
                  "overlay": { "mode": "solid", "color": "#000000" }
                }
                """));
    assertNotNull(posterAndStill);
    assertEquals(
        "https://cdn.example/still.png",
        posterAndStill.resolveChannelFullBleedCoverMedia().image.url);
    assertEquals(
        "https://cdn.example/poster.png",
        posterAndStill.resolveChannelFullBleedCoverMedia().video.posterUrl);

    PopupContent mediaOnly =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "showTextAndButtons": false,
                  "mediaPlacement": "background",
                  "image": { "url": "https://cdn.example/a.png" },
                  "title": "Hidden"
                }
                """));
    assertNotNull(mediaOnly);
    assertFalse(mediaOnly.resolveShowTextAndButtons());
    assertTrue(mediaOnly.isMediaOnlyTapTarget());
  }

  @Test
  public void colorOnlyFullscreenDoesNotPrefetchHiddenAttachments() throws Exception {
    PopupContent colorOnly =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "fullscreen",
                  "mediaPlacement": "background",
                  "fullscreenBackground": "color",
                  "image": { "url": "https://cdn.example/hidden.png" },
                  "video": {
                    "url": "https://cdn.example/hidden.mp4",
                    "posterUrl": "https://cdn.example/hidden-poster.png"
                  }
                }
                """));
    assertNotNull(colorOnly);
    assertFalse(colorOnly.usesDisplayedFullBleedBackgroundMedia());
    assertFalse(colorOnly.rendersVideoMedia());
    assertFalse(colorOnly.drawsImage());
    assertNull(OptikpiInAppController.imagePrefetchUrl(colorOnly));
  }

  @Test
  public void textOnlyLegacyModalHasStackedPlacementButNoMedia() throws Exception {
    PopupContent textOnly =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "title": "Hello"
                }
                """));
    assertNotNull(textOnly);
    assertTrue(textOnly.usesLegacyStackedPopup());
    assertFalse(textOnly.hasMedia());
  }

  @Test
  public void undeliverableExplicitVideoBackgroundIsNotLegacyStacked() throws Exception {
    PopupContent modalVideoBackgroundNoUrl =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "size": "md",
                  "mediaPlacement": "background",
                  "fullscreenBackground": "video",
                  "image": { "url": "https://cdn.example/still.png" },
                  "overlay": { "mode": "solid", "color": "#000000" }
                }
                """));
    assertNotNull(modalVideoBackgroundNoUrl);
    assertFalse(modalVideoBackgroundNoUrl.usesLegacyStackedPopup());
    assertFalse(modalVideoBackgroundNoUrl.usesDisplayedFullBleedBackgroundMedia());
    assertTrue(modalVideoBackgroundNoUrl.hasMedia());
  }

  @Test
  public void effectiveFullscreenBackgroundWithoutStoredDefault() throws Exception {
    PopupContent withImage =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "fullscreen",
                  "image": { "url": "https://cdn.example/bg.png" }
                }
                """));
    assertNull(withImage.fullscreenBackground);
    assertEquals(PopupFullscreenBackground.image, withImage.getEffectiveFullscreenBackground());

    PopupContent noMedia =
        PopupContent.tryParse(new JSONObject("{\"layout\": \"fullscreen\"}"));
    assertEquals(PopupFullscreenBackground.color, noMedia.getEffectiveFullscreenBackground());
  }

  @Test
  public void videoPosterAndDefaults() throws Exception {
    PopupContent withPoster =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "fullscreen",
                  "image": { "url": "https://cdn.example/img.jpg" },
                  "video": {
                    "url": "https://cdn.example/v.mp4",
                    "posterUrl": "https://cdn.example/poster.jpg"
                  }
                }
                """));
    assertEquals("https://cdn.example/poster.jpg", withPoster.getEffectiveVideoPosterUrl());

    PopupContent gradient =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "fullscreen",
                  "image": { "url": "gradient:#000000,#FFFFFF" },
                  "video": { "url": "https://cdn.example/v.mp4" }
                }
                """));
    assertNull(gradient.getEffectiveVideoPosterUrl());

    PopupContent blankVideo =
        PopupContent.tryParse(
            new JSONObject(
                """
                { "layout": "modal", "video": { "url": "  " } }
                """));
    assertNull(blankVideo.video);
  }

  @Test
  public void rendersVideoMediaOnlyForMediaLayouts() throws Exception {
    PopupContent classic =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "fullscreenBackground": "color",
                  "image": { "url": "https://cdn.example/img.jpg" },
                  "video": {
                    "url": "https://cdn.example/v.mp4",
                    "posterUrl": "https://cdn.example/poster.jpg"
                  }
                }
                """));
    assertNotNull(classic);
    assertFalse(classic.rendersVideoMedia());
    assertEquals("https://cdn.example/poster.jpg", classic.getEffectiveVideoPosterUrl());
    assertFalse(classic.drawsImage());

    PopupContent media =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "fullscreen",
                  "image": { "url": "https://cdn.example/img.jpg" },
                  "video": { "url": "https://cdn.example/v.mp4" }
                }
                """));
    assertTrue(media.rendersVideoMedia());

    PopupContent imageOnly =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "imageOnly",
                  "video": { "url": "https://cdn.example/v.mp4" }
                }
                """));
    assertTrue(imageOnly.rendersVideoMedia());

    PopupContent iabModal =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "size": "iab_300x250",
                  "image": { "url": "https://cdn.example/img.jpg" },
                  "video": { "url": "https://cdn.example/v.mp4" }
                }
                """));
    assertFalse(iabModal.rendersVideoMedia());

    PopupContent toast =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "toast",
                  "size": "sm",
                  "image": { "url": "https://cdn.example/img.jpg" },
                  "video": { "url": "https://cdn.example/v.mp4" }
                }
                """));
    assertFalse(toast.rendersVideoMedia());

    PopupContent mediaModal =
        PopupContent.tryParse(
            new JSONObject(
                """
                {
                  "layout": "modal",
                  "size": "md",
                  "image": { "url": "https://cdn.example/img.jpg" },
                  "video": { "url": "https://cdn.example/v.mp4" }
                }
                """));
    assertTrue(mediaModal.rendersVideoMedia());
  }
}