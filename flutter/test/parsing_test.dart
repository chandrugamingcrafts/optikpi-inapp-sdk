import 'dart:convert';
import 'dart:io';
import 'dart:ui' show Color;

import 'package:flutter_test/flutter_test.dart';
import 'package:optikpi_inapp/src/logic/player_token.dart';
import 'package:optikpi_inapp/optikpi_inapp.dart';
import 'package:optikpi_inapp/src/source/mock_templates.dart';

import 'support/contract_fixtures.dart';

void main() {
  group('contract/fixtures/content-cases.json', () {
    final fixture = readFixture('content-cases.json') as Map<String, dynamic>;
    final base = fixture['base'] as Map<String, dynamic>;
    for (final c in (fixture['cases'] as List).cast<Map<String, dynamic>>()) {
      test(c['name'] as String, () {
        final content = PopupContent.tryParse(contentCaseInput(base, c));
        if (c['expect'] == null) {
          expect(content, isNull);
        } else {
          expect(content, isNotNull);
          expectMatchesFixture(content!.toJson(), c['expect']);
        }
      });
    }
  });

  group('contract/fixtures/layouts', () {
    final files =
        Directory('${contractFixtures.path}/layouts').listSync().whereType<File>().toList()
          ..sort((a, b) => a.path.compareTo(b.path));
    final canonicalNames = PopupLayout.values.map((l) => '${l.name}.json').toSet();

    test('contains one canonical file per layout', () {
      expect(files.map((f) => f.uri.pathSegments.last).toSet(), containsAll(canonicalNames));
    });

    for (final file in files) {
      final name = file.uri.pathSegments.last;
      final isCanonical = canonicalNames.contains(name);
      test(
        '$name parses${isCanonical ? ' and matches the bundled template of its layout' : ''}',
        () {
          final json = readFixture('layouts/$name') as Map<String, dynamic>;
          final content = PopupContent.tryParse(json);
          expect(content, isNotNull);
          expect(content!.layout.name, json['layout']);
          // Round-trip through toJson() must be lossless.
          expect(PopupContent.tryParse(content.toJson())!.toJson(), content.toJson());
          if (isCanonical) {
            // The mock source serves these, so a fixture edit must reach the templates too.
            final template = mockPopupTemplates.firstWhere(
              (t) => t.content['layout'] == json['layout'],
            );
            expect(template.content, json);
          }
        },
      );
    }
  });

  group('media and web-field sample fixtures', () {
    test('modal-video.json parses video, overlay, contentLevel and web fields', () {
      final json = readFixture('layouts/modal-video.json') as Map<String, dynamic>;
      final content = PopupContent.tryParse(json)!;
      expect(content.layout, PopupLayout.modal);
      expect(content.size, PopupSize.lg);
      expect(content.hasMediaBackground, isTrue);
      expect(content.fullscreenBackground, PopupFullscreenBackground.image);
      expect(content.contentLevel, PopupContentLevel.level4);
      expect(content.video, isNotNull);
      expect(content.video!.url, contains('popup-fullscreen-sample.mp4'));
      expect(content.video!.loop, isTrue);
      expect(content.video!.muted, isTrue);
      expect(content.effectiveVideoPosterUrl, content.image!.url);
      expect(content.overlay, isNotNull);
      expect(content.overlay!.mode, PopupOverlayMode.solid);
      expect(content.overlay!.color, const Color(0x00000000));
      expect(content.overlay!.endColor, const Color(0xCC000000));
      expect(content.overlay!.angle, 180);
      expect(content.overlay!.css, 'rgba(164, 114, 192, 0.84)');
      expect(content.overlay!.opacity, 0.1);
      expect(content.webLayout, PopupWebLayout.modal);
      expect(content.webSize, PopupSize.md);
      expect(content.webContentLevel, 2);
    });

    test('webContentLevel keeps 1..3 (3 = bottom on Web) and drops anything else', () {
      final json = readFixture('layouts/modal-video.json') as Map<String, dynamic>;
      for (final level in [1, 2, 3]) {
        final content = PopupContent.tryParse({...json, 'webContentLevel': level})!;
        expect(content.webContentLevel, level);
        expect(content.toJson()['webContentLevel'], level);
      }
      for (final level in [0, 4, '3', 2.5]) {
        expect(PopupContent.tryParse({...json, 'webContentLevel': level})!.webContentLevel, isNull);
      }
    });

    test('fullscreen-gif.json parses animated GIF, overlay and web fields losslessly', () {
      final json = readFixture('layouts/fullscreen-gif.json') as Map<String, dynamic>;
      final content = PopupContent.tryParse(json)!;
      expect(content.layout, PopupLayout.fullscreen);
      expect(content.size, PopupSize.lg);
      expect(content.hasMediaBackground, isTrue);
      expect(content.video, isNull);
      expect(content.image!.url, contains('popup-animated-sample.gif'));
      expect(content.overlay!.mode, PopupOverlayMode.solid);
      expect(content.overlay!.color, const Color(0xFF000000));
      expect(content.overlay!.endColor, const Color(0x00000000));
      expect(content.overlay!.css, 'rgb(193, 127, 230)');
      expect(content.overlay!.opacity, 0.45);
      expect(content.contentLevel, PopupContentLevel.level4);
      expect(content.webLayout, PopupWebLayout.modal);
      expect(content.webSize, PopupSize.md);
      expect(content.webContentLevel, 2);
      expect(content.webImage?.url, content.image!.url);
      expect(content.buttons, hasLength(2));
      expect(content.buttons[0].webAction?.type, PopupWebActionType.url);
      expect(content.buttons[0].webAction?.openInNewTab, isTrue);
      expect(content.buttons[1].webAction?.openInNewTab, isFalse);
    });

    test('effectiveVideoPosterUrl skips gradient images and prefers video.posterUrl', () {
      final withPoster =
          PopupContent.tryParse({
            'layout': 'fullscreen',
            'image': {'url': 'https://cdn.example/img.jpg'},
            'video': {
              'url': 'https://cdn.example/v.mp4',
              'posterUrl': 'https://cdn.example/poster.jpg',
              'muted': true,
            },
          })!;
      expect(withPoster.effectiveVideoPosterUrl, 'https://cdn.example/poster.jpg');

      final withGradient =
          PopupContent.tryParse({
            'layout': 'fullscreen',
            'image': {'url': 'gradient:#000000,#FFFFFF'},
            'video': {'url': 'https://cdn.example/v.mp4', 'muted': true},
          })!;
      expect(withGradient.effectiveVideoPosterUrl, isNull);
    });

    test('video defaults loop and muted to true and ignores blank url', () {
      final parsed =
          PopupContent.tryParse({
            'layout': 'modal',
            'video': {
              'url': 'https://cdn.example/clip.mp4',
              'posterUrl': 'https://cdn.example/poster.jpg',
            },
          })!;
      expect(parsed.video?.url, 'https://cdn.example/clip.mp4');
      expect(parsed.video?.posterUrl, 'https://cdn.example/poster.jpg');
      expect(parsed.video?.loop, isTrue);
      expect(parsed.video?.muted, isTrue);
      expect(parsed.effectiveFullscreenBackground, PopupFullscreenBackground.video);

      final blank =
          PopupContent.tryParse({
            'layout': 'modal',
            'video': {'url': '  ', 'muted': true},
          })!;
      expect(blank.video, isNull);
    });

    test('overlay parses gradient, clamps opacity, and drops invalid mode', () {
      final parsed =
          PopupContent.tryParse({
            'layout': 'modal',
            'overlay': {
              'mode': 'gradient',
              'color': 'rgba(0,0,0,0)',
              'endColor': 'rgba(0,0,0,0.8)',
              'css': 'linear-gradient(180deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.8) 100%)',
              'opacity': 1.5,
            },
          })!;
      expect(parsed.overlay?.mode, PopupOverlayMode.gradient);
      expect(parsed.overlay?.color, const Color(0x00000000));
      expect(parsed.overlay?.endColor, const Color(0xCC000000));
      expect(parsed.overlay?.angle, 180);
      expect(parsed.overlay?.opacity, 1.0);

      final invalid =
          PopupContent.tryParse({
            'layout': 'modal',
            'overlay': {'mode': 'radial', 'color': '#000000'},
          })!;
      expect(invalid.overlay, isNull);
    });

    test('fullscreenBackground color hides full-bleed media when attachments remain', () {
      final colorOnlyModal =
          PopupContent.tryParse({
            'layout': 'modal',
            'size': 'lg',
            'mediaPlacement': 'background',
            'fullscreenBackground': 'color',
            'theme': {'background': '#A73535'},
            'video': {'url': 'https://cdn.example/clip.mp4'},
            'overlay': {'mode': 'gradient', 'opacity': 0.3},
          })!;
      expect(colorOnlyModal.fullscreenBackground, PopupFullscreenBackground.color);
      expect(colorOnlyModal.usesDisplayedFullBleedBackgroundMedia(), isFalse);
      expect(colorOnlyModal.rendersVideoMedia(), isFalse);
      expect(colorOnlyModal.resolveChannelFullBleedCoverMedia().video, isNull);
    });

    test('fullscreenBackground video resolves cover media and display flags', () {
      final videoBackground =
          PopupContent.tryParse({
            'layout': 'modal',
            'mediaPlacement': 'background',
            'fullscreenBackground': 'video',
            'video': {'url': 'https://cdn.example/clip.mp4'},
            'overlay': {'mode': 'solid', 'color': '#000000'},
          })!;
      expect(videoBackground.resolveFullscreenBackground(), PopupFullscreenBackground.video);
      expect(videoBackground.usesDisplayedFullBleedBackgroundMedia(), isTrue);
      expect(videoBackground.resolveChannelFullBleedCoverMedia().video?.url,
          'https://cdn.example/clip.mp4');
      expect(videoBackground.resolveChannelFullBleedCoverMedia().image, isNull);

      final videoWithPosterOnly =
          PopupContent.tryParse({
            'layout': 'fullscreen',
            'fullscreenBackground': 'video',
            'mediaPlacement': 'background',
            'video': {
              'url': 'https://cdn.example/clip.mp4',
              'posterUrl': 'https://cdn.example/poster.jpg',
            },
            'overlay': {'mode': 'gradient', 'opacity': 0},
          })!;
      final posterCover = videoWithPosterOnly.resolveChannelFullBleedCoverMedia();
      expect(posterCover.image, isNull);
      expect(posterCover.video?.url, 'https://cdn.example/clip.mp4');
      expect(videoWithPosterOnly.drawsImage(), isTrue);

      final fullscreenVideo =
          PopupContent.tryParse({
            'layout': 'fullscreen',
            'fullscreenBackground': 'video',
            'video': {'url': 'https://cdn.example/bg.mp4'},
          })!;
      expect(fullscreenVideo.usesDisplayedFullBleedBackgroundMedia(), isTrue);
    });

    test('legacy image-mode fullscreen with video-only still delivers full-bleed video', () {
      final legacyVideoOnly =
          PopupContent.tryParse({
            'layout': 'fullscreen',
            'fullscreenBackground': 'image',
            'video': {'url': 'https://cdn.example/legacy-bg.mp4'},
          })!;
      expect(legacyVideoOnly.usesDisplayedFullBleedBackgroundMedia(), isTrue);
      final cover = legacyVideoOnly.resolveChannelFullBleedCoverMedia();
      expect(cover.video?.url, 'https://cdn.example/legacy-bg.mp4');
      expect(cover.image, isNull);
    });

    test('full-bleed cover keeps still fallback distinct from video posterUrl', () {
      final withPosterAndStill =
          PopupContent.tryParse({
            'layout': 'modal',
            'mediaPlacement': 'background',
            'fullscreenBackground': 'video',
            'image': {'url': 'https://cdn.example/still.png', 'alt': 'Still'},
            'video': {
              'url': 'https://cdn.example/clip.mp4',
              'posterUrl': 'https://cdn.example/poster.png',
            },
            'overlay': {'mode': 'solid', 'color': '#000000'},
          })!;
      final cover = withPosterAndStill.resolveChannelFullBleedCoverMedia();
      expect(cover.image?.url, 'https://cdn.example/still.png');
      expect(cover.video?.posterUrl, 'https://cdn.example/poster.png');
    });

    test('showTextAndButtons and legacy contentTextRequired hide copy', () {
      final mediaOnly =
          PopupContent.tryParse({
            'layout': 'modal',
            'showTextAndButtons': false,
            'mediaPlacement': 'background',
            'image': {'url': 'https://cdn.example/a.png'},
            'title': 'Hidden',
            'buttons': [
              {
                'label': 'CTA',
                'style': 'primary',
                'action': {'type': 'dismiss'},
              },
            ],
          })!;
      expect(mediaOnly.resolveShowTextAndButtons(), isFalse);
      expect(mediaOnly.isMediaOnlyTapTarget(), isTrue);

      final legacy =
          PopupContent.tryParse({
            'layout': 'modal',
            'contentTextRequired': false,
            'mediaPlacement': 'background',
            'image': {'url': 'https://cdn.example/a.png'},
          })!;
      expect(legacy.resolveShowTextAndButtons(), isFalse);
    });

    test('mediaPlacement defaults preserve legacy card-band creatives', () {
      final legacyModal =
          PopupContent.tryParse({
            'layout': 'modal',
            'image': {'url': 'https://cdn.example/a.png'},
          })!;
      expect(legacyModal.mediaPlacement, isNull);
      expect(legacyModal.resolveMediaPlacement(), PopupMediaPlacement.modal);
      expect(legacyModal.usesLegacyStackedPopup(), isTrue);
      expect(legacyModal.usesDisplayedFullBleedBackgroundMedia(), isFalse);

      final fullBleed =
          PopupContent.tryParse({
            'layout': 'modal',
            'mediaPlacement': 'background',
            'image': {'url': 'https://cdn.example/a.png'},
            'overlay': {'mode': 'solid', 'color': '#000000'},
          })!;
      expect(fullBleed.usesDisplayedFullBleedBackgroundMedia(), isTrue);
    });

    test('contentLevel and fullscreenBackground defaults and fallbacks', () {
      expect(
        PopupContent.tryParse({'layout': 'fullscreen', 'contentLevel': 2})!.contentLevel,
        PopupContentLevel.level2,
      );
      expect(
        PopupContent.tryParse({'layout': 'fullscreen', 'contentLevel': 9})!.contentLevel,
        PopupContentLevel.level4,
      );
      expect(
        PopupContent.tryParse({'layout': 'fullscreen', 'contentLevel': 'top'})!.contentLevel,
        PopupContentLevel.level4,
      );
      expect(
        PopupContent.tryParse({
          'layout': 'fullscreen',
          'image': {'url': 'https://cdn.example/bg.png'},
        })!.effectiveFullscreenBackground,
        PopupFullscreenBackground.image,
      );
      expect(
        PopupContent.tryParse({'layout': 'fullscreen'})!.effectiveFullscreenBackground,
        PopupFullscreenBackground.color,
      );
      expect(
        PopupContent.tryParse({
          'layout': 'fullscreen',
          'image': {'url': 'https://cdn.example/bg.png'},
          'fullscreenBackground': 'color',
        })!.effectiveFullscreenBackground,
        PopupFullscreenBackground.color,
      );
    });
  });

  group('contract/fixtures/fetch-response-cases.json', () {
    final fixture = readFixture('fetch-response-cases.json') as Map<String, dynamic>;
    for (final c in (fixture['cases'] as List).cast<Map<String, dynamic>>()) {
      test(c['name'] as String, () {
        final result = PopupFetchResult.fromJson(c['response']);
        expect(result.popups.map((p) => p.id).toList(), c['expectIds']);
        expect(result.nextCheckAfterSec, c['expectNextCheckAfterSec']);
      });
    }
  });

  test('gradient image colours', () {
    final image = PopupImage.tryParse({'url': 'gradient:#7F56D9,#F04438'})!;
    expect(image.isGradient, isTrue);
    expect(image.gradientColors, [const Color(0xFF7F56D9), const Color(0xFFF04438)]);
    final bad = PopupImage.tryParse({'url': 'gradient:nope'})!;
    expect(bad.gradientColors, hasLength(2));
  });

  test('isDarkBackground matches the reference rule', () {
    expect(const PopupTheme(background: Color(0xFF101828)).isDarkBackground, isTrue);
    expect(const PopupTheme(background: Color(0xFFFFFFFF)).isDarkBackground, isFalse);
  });

  test('toJson round-trips', () {
    final content = PopupContent.tryParse(readFixture('layouts/modal.json'))!;
    final again = PopupContent.tryParse(content.toJson())!;
    expect(again.toJson(), content.toJson());
  });

  test('every bundled template parses, and all 6 layouts are covered', () {
    final parsed = mockPopupTemplates.map((t) => PopupContent.tryParse(t.content)).toList();
    expect(parsed, everyElement(isNotNull));
    expect(parsed.map((c) => c!.layout).toSet(), PopupLayout.values.toSet());
  });

  test('InAppPopup dates parse to UTC; expiry is exclusive of the end', () {
    final popup =
        InAppPopup.tryParse({
          'id': 'a',
          'trackingId': 't',
          'createdAt': '2026-10-01T12:00:00+02:00',
          'expiresAt': '2026-10-02T00:00:00Z',
          'content': {'layout': 'modal'},
        })!;
    expect(popup.createdAt, DateTime.utc(2026, 10, 1, 10));
    expect(popup.isExpiredAt(DateTime.utc(2026, 10, 1, 23, 59)), isFalse);
    expect(popup.isExpiredAt(DateTime.utc(2026, 10, 2)), isTrue);
  });

  test('mock pop-up ids are per player, like the server\'s', () async {
    PopupRequestContext player(String id) => PopupRequestContext(
      baseUrl: 'https://inapp.test',
      workspaceId: 'ws1',
      playerId: id,
      apiKey: 'key',
      playerToken: 'token',
    );
    final a = await PopupSource.mock().fetch(player('p1'));
    final b = await PopupSource.mock().fetch(player('p2'));
    expect(
      a.popups.map((p) => p.id).toSet().intersection(b.popups.map((p) => p.id).toSet()),
      isEmpty,
    );
    expect(
      a.popups
          .map((p) => p.trackingId)
          .toSet()
          .intersection(b.popups.map((p) => p.trackingId).toSet()),
      isEmpty,
    );
  });

  group('player token (contract/fixtures/player-token-cases.json)', () {
    final cases =
        (jsonDecode(File('../contract/fixtures/player-token-cases.json').readAsStringSync())
                as Map)['cases']
            as List;
    String encode(Object? value) =>
        base64Url.encode(utf8.encode(jsonEncode(value))).replaceAll('=', '');
    for (final item in cases.cast<Map<String, dynamic>>()) {
      test(item['name'] as String, () {
        final token =
            item.containsKey('raw')
                ? item['raw'] as String
                : '${encode({'alg': 'ES256'})}.${encode(item['payload'])}.sig';
        final claims = PlayerTokenClaims.tryRead(token);
        final expected = item['expect'] as Map?;
        expect(claims?.playerId, expected?['playerId']);
        expect(claims?.workspaceId, expected?['workspaceId']);
      });
    }
  });
}
