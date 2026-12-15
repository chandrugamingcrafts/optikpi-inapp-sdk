import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:optikpi_inapp/optikpi_inapp.dart';
import 'package:optikpi_inapp/src/render/popup_image_cache.dart';
import 'package:optikpi_inapp/src/render/popup_media.dart';

import 'support/contract_fixtures.dart';

// Minimal valid 1×1 transparent GIF (GIF89a) so Image.memory decodes it without network access.
final _sampleGifBytes = base64Decode('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');

// Minimal valid 1×1 PNG for fallback still image tests.
final _samplePngBytes = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
);

PopupImageCache _fakeCache(Map<String, List<int>> assets) {
  return PopupImageCache(
    client: MockClient((request) async {
      final bytes = assets[request.url.toString()];
      if (bytes != null) return http.Response.bytes(bytes, 200);
      return http.Response('not found', 404);
    }),
  );
}

Future<List<String>> _pumpPopup(
  WidgetTester tester,
  PopupContent content, {
  PopupImageCache? images,
  PopupVideoBuilder? videoBuilder,
  Size size = const Size(390, 844),
}) async {
  final taps = <String>[];
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      home: Stack(
        children: [
          const Positioned.fill(child: ColoredBox(color: Colors.black)),
          Positioned.fill(
            child: PopupView(
              content: content,
              images: images,
              videoBuilder: videoBuilder,
              onButton: (i) => taps.add('button $i'),
              onImageTap: () => taps.add('image'),
              onClose: () => taps.add('close'),
              onOutsideTap: () => taps.add('outside'),
            ),
          ),
        ],
      ),
    ),
  );
  return taps;
}

void main() {
  testWidgets('fullscreen + animated GIF renders full-bleed media, overlay and light secondary '
      'button while ignoring web fields', (tester) async {
    final json = readFixture('layouts/fullscreen-gif.json') as Map<String, dynamic>;
    final content = PopupContent.tryParse(json)!;
    final cache = _fakeCache({content.image!.url: _sampleGifBytes});
    await cache.load(content.image!.url);

    final taps = await _pumpPopup(tester, content, images: cache);
    expect(tester.takeException(), isNull);

    // Full-bleed card fills the entire screen regardless of webLayout: 'modal'.
    expect(tester.getSize(find.byKey(PopupKeys.card)), const Size(390, 844));
    expect(find.byType(PopupMediaView), findsOneWidget);
    expect(find.byType(Image), findsOneWidget);
    expect(find.byKey(PopupKeys.mediaOverlay), findsOneWidget);

    // Secondary button on a media background uses white foreground for contrast.
    final secondaryText = tester.widget<Text>(find.text('Test deposit'));
    expect(secondaryText.style?.color, const Color(0xFFFFFFFF));

    await tester.tap(find.byKey(PopupKeys.button(0)));
    await tester.tap(find.byKey(PopupKeys.button(1)));
    await tester.tap(find.byKey(PopupKeys.close));
    expect(taps, ['button 0', 'button 1', 'close']);
  });

  testWidgets('modal + video plays video with poster and falls back to still image on error', (
    tester,
  ) async {
    final json = readFixture('layouts/modal-video.json') as Map<String, dynamic>;
    final content = PopupContent.tryParse(json)!;
    final cache = _fakeCache({content.image!.url: _samplePngBytes});
    await cache.load(content.image!.url);

    PopupVideo? receivedVideo;
    String? receivedPoster;
    VoidCallback? triggerError;

    final taps = await _pumpPopup(
      tester,
      content,
      images: cache,
      videoBuilder: (context, video, {posterUrl, required onError}) {
        receivedVideo = video;
        receivedPoster = posterUrl;
        triggerError = onError;
        return const ColoredBox(key: ValueKey('fake_video'), color: Colors.blue);
      },
    );
    expect(tester.takeException(), isNull);

    expect(receivedVideo?.url, content.video!.url);
    expect(receivedVideo?.loop, isTrue);
    expect(receivedVideo?.muted, isTrue);
    expect(receivedPoster, content.image!.url);
    expect(find.byKey(PopupKeys.video), findsOneWidget);
    expect(find.byKey(const ValueKey('fake_video')), findsOneWidget);
    expect(find.byKey(PopupKeys.mediaOverlay), findsOneWidget);
    expect(find.byType(Image), findsNothing);

    // Simulate playback error -> switches to fallback still image.
    triggerError!();
    await tester.pump();
    expect(find.byKey(PopupKeys.video), findsNothing);
    expect(find.byType(PopupImageView), findsOneWidget);
    expect(find.byType(Image), findsOneWidget);

    // Tapping outside does not close (tapOutsideToClose: false), CTA and close still work.
    await tester.tapAt(const Offset(5, 5));
    await tester.tap(find.byKey(PopupKeys.button(0)));
    await tester.tap(find.byKey(PopupKeys.close));
    expect(taps, ['button 0', 'close']);
  });

  testWidgets('contentLevel 1..4 positions text from top to bottom on fullscreen and media modal', (
    tester,
  ) async {
    for (final layout in [PopupLayout.fullscreen, PopupLayout.modal]) {
      final yByLevel = <PopupContentLevel, double>{};
      for (final level in PopupContentLevel.values) {
        final content =
            PopupContent.tryParse({
              'version': 1,
              'layout': layout.name,
              'size': 'lg',
              'image': {'url': 'gradient:#101828,#7F56D9'},
              'title': 'Positioned headline',
              'body': 'Short body copy.',
              'buttons': [
                {
                  'label': 'Go',
                  'style': 'primary',
                  'action': {'type': 'dismiss'},
                },
              ],
              'fullscreenBackground': 'image',
              'contentLevel': level.value,
            })!;
        await _pumpPopup(tester, content);
        yByLevel[level] = tester.getTopLeft(find.text('Positioned headline')).dy;
      }
      expect(
        yByLevel[PopupContentLevel.level1]!,
        lessThan(yByLevel[PopupContentLevel.level2]!),
        reason: '${layout.name} level 1 < 2',
      );
      expect(
        yByLevel[PopupContentLevel.level2]!,
        lessThan(yByLevel[PopupContentLevel.level3]!),
        reason: '${layout.name} level 2 < 3',
      );
      expect(
        yByLevel[PopupContentLevel.level3]!,
        lessThan(yByLevel[PopupContentLevel.level4]!),
        reason: '${layout.name} level 3 < 4',
      );
    }
  });

  testWidgets('PopupOverlayLayer renders solid and gradient overlays with opacity fallback', (
    tester,
  ) async {
    await tester.pumpWidget(
      const Directionality(
        textDirection: TextDirection.ltr,
        child: PopupOverlayLayer(
          overlay: PopupOverlay(mode: PopupOverlayMode.solid, color: Color(0xFF112233)),
          fallbackOpacity: 0.4,
        ),
      ),
    );
    expect(tester.widget<Opacity>(find.byType(Opacity)).opacity, 0.4);
    expect(tester.widget<ColoredBox>(find.byType(ColoredBox)).color, const Color(0xFF112233));

    await tester.pumpWidget(
      const Directionality(
        textDirection: TextDirection.ltr,
        child: PopupOverlayLayer(
          overlay: PopupOverlay(
            mode: PopupOverlayMode.gradient,
            color: Color(0x00000000),
            endColor: Color(0xCC000000),
            angle: 180,
            opacity: 0.75,
          ),
          fallbackOpacity: 0.4,
        ),
      ),
    );
    expect(tester.widget<Opacity>(find.byType(Opacity)).opacity, 0.75);
    final decoration =
        tester.widget<DecoratedBox>(find.byType(DecoratedBox)).decoration as BoxDecoration;
    final gradient = decoration.gradient! as LinearGradient;
    expect(gradient.colors, [const Color(0x00000000), const Color(0xCC000000)]);
    expect((gradient.begin as Alignment).x, closeTo(0, 1e-6));
    expect((gradient.begin as Alignment).y, closeTo(-1, 1e-6));
    expect((gradient.end as Alignment).x, closeTo(0, 1e-6));
    expect((gradient.end as Alignment).y, closeTo(1, 1e-6));
  });

  testWidgets('fullscreenBackground color suppresses media and uses theme text colour', (
    tester,
  ) async {
    final content =
        PopupContent.tryParse({
          'version': 1,
          'layout': 'fullscreen',
          'size': 'lg',
          'image': {'url': 'gradient:#101828,#7F56D9'},
          'fullscreenBackground': 'color',
          'title': 'Solid background',
          'buttons': [
            {
              'label': 'Secondary',
              'style': 'secondary',
              'action': {'type': 'dismiss'},
            },
          ],
          'theme': {
            'background': '#FFFFFF',
            'text': '#101828',
            'primary': '#7F56D9',
            'overlayOpacity': 0.2,
            'radius': 0,
          },
        })!;
    await _pumpPopup(tester, content);
    expect(find.byType(PopupMediaView), findsNothing);
    final secondaryText = tester.widget<Text>(find.text('Secondary'));
    expect(secondaryText.style?.color, const Color(0xFF101828));
  });

  testWidgets('modal without media keeps theme text colour and omits PopupMediaView', (
    tester,
  ) async {
    final content =
        PopupContent.tryParse({
          'version': 1,
          'layout': 'modal',
          'size': 'sm',
          'title': 'Plain modal',
          'body': 'No image or video here.',
          'buttons': [
            {
              'label': 'Dismiss',
              'style': 'secondary',
              'action': {'type': 'dismiss'},
            },
          ],
          'theme': {
            'background': '#FFFFFF',
            'text': '#101828',
            'primary': '#7F56D9',
            'overlayOpacity': 0.5,
            'radius': 16,
          },
        })!;
    await _pumpPopup(tester, content);
    expect(find.byType(PopupMediaView), findsNothing);
    final secondaryText = tester.widget<Text>(find.text('Dismiss'));
    expect(secondaryText.style?.color, const Color(0xFF101828));
  });
}
