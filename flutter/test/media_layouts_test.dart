import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:optikpi_inapp/optikpi_inapp.dart';
import 'package:optikpi_inapp/src/render/popup_image_cache.dart';
import 'package:optikpi_inapp/src/render/popup_media.dart';
import 'package:video_player/video_player.dart';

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
  testWidgets('bundled modal.json keeps card-band media (legacy stacked placement)', (
    tester,
  ) async {
    final json = readFixture('layouts/modal.json') as Map<String, dynamic>;
    final content = PopupContent.tryParse(json)!;
    expect(content.usesLegacyStackedPopup(), isTrue);
    await _pumpPopup(tester, content);
    expect(find.byKey(PopupKeys.legacyModal), findsOneWidget);
    expect(find.byKey(PopupKeys.modalCoverMedia), findsNothing);
  });

  testWidgets('bundled fullscreen.json uses legacy 52% media split', (tester) async {
    final json = readFixture('layouts/fullscreen.json') as Map<String, dynamic>;
    final content = PopupContent.tryParse(json)!;
    expect(content.usesLegacyStackedPopup(), isTrue);
    await _pumpPopup(tester, content);
    expect(find.byKey(PopupKeys.legacyFullscreen), findsOneWidget);
    expect(find.byKey(PopupKeys.mediaOverlay), findsNothing);
  });

  testWidgets('large full-background modal maps content level 4 to bottom placement', (
    tester,
  ) async {
    final content =
        PopupContent.tryParse({
          'version': 1,
          'layout': 'modal',
          'size': 'lg',
          'mediaPlacement': 'background',
          'fullscreenBackground': 'image',
          'image': {'url': 'gradient:#101828,#7F56D9'},
          'title': 'Headline',
          'contentLevel': 4,
          'buttons': [
            {
              'label': 'Go',
              'style': 'primary',
              'action': {'type': 'dismiss'},
            },
          ],
        })!;
    await _pumpPopup(tester, content);
    expect(content.resolveMobileModalContentLevel(), PopupContentLevel.level3);
    final titleY = tester.getTopLeft(find.text('Headline')).dy;
    final cardBox = tester.getSize(find.byKey(PopupKeys.card));
    expect(titleY, greaterThan(cardBox.height * 0.45));
  });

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
    expect(receivedPoster, content.effectiveVideoPosterUrl);
    expect(find.byKey(PopupKeys.videoPlayer(content.video!.url)), findsOneWidget);
    expect(find.byKey(const ValueKey('fake_video')), findsOneWidget);
    expect(find.byKey(PopupKeys.mediaOverlay), findsOneWidget);
    expect(find.byType(Image), findsNothing);

    // Simulate playback error -> switches to fallback still image.
    triggerError!();
    await tester.pump();
    expect(find.byKey(PopupKeys.videoPlayer(content.video!.url)), findsNothing);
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
      const viewport = Size(390, 844);
      for (final level in PopupContentLevel.values) {
        final content =
            PopupContent.tryParse({
              'version': 1,
              'layout': layout.name,
              'size': 'lg',
              'mediaPlacement': 'background',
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
        await _pumpPopup(tester, content, size: viewport);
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
      if (layout == PopupLayout.fullscreen) {
        expect(
          yByLevel[PopupContentLevel.level3]!,
          lessThan(yByLevel[PopupContentLevel.level4]!),
          reason: '${layout.name} level 3 < 4',
        );
      } else {
        expect(
          yByLevel[PopupContentLevel.level4]!,
          closeTo(yByLevel[PopupContentLevel.level3]!, 1),
          reason: '${layout.name} large mobile modal maps level 4 to bottom (3)',
        );
      }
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

    // Non-cardinal angle on a non-square 390×844 surface preserves the true 45° pixel direction.
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      const Directionality(
        textDirection: TextDirection.ltr,
        child: PopupOverlayLayer(
          overlay: PopupOverlay(
            mode: PopupOverlayMode.gradient,
            color: Color(0x00000000),
            endColor: Color(0xCC000000),
            angle: 45,
          ),
          fallbackOpacity: 0.5,
        ),
      ),
    );
    final angledDecoration =
        tester.widget<DecoratedBox>(find.byType(DecoratedBox)).decoration as BoxDecoration;
    final angledGradient = angledDecoration.gradient! as LinearGradient;
    final end = angledGradient.end as Alignment;
    // Pixel offset from center: (end.x * W/2, end.y * H/2). At 45°, dx == -dy.
    expect(end.x * 390 / 2, closeTo(-end.y * 844 / 2, 1e-6));
  });

  testWidgets(
    'fullscreenBackground color suppresses media, skips default overlay, and uses theme text colour',
    (tester) async {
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
              'overlayOpacity': 1.0,
              'radius': 0,
            },
          })!;
      await _pumpPopup(tester, content);
      expect(find.byType(PopupMediaView), findsNothing);
      expect(find.byKey(PopupKeys.mediaOverlay), findsNothing);
      final secondaryText = tester.widget<Text>(find.text('Secondary'));
      expect(secondaryText.style?.color, const Color(0xFF101828));
    },
  );

  testWidgets(
    'fullscreen without media skips default overlay unless overlay is explicitly supplied',
    (tester) async {
      final withoutOverlay =
          PopupContent.tryParse({
            'version': 1,
            'layout': 'fullscreen',
            'size': 'lg',
            'title': 'Plain fullscreen',
            'theme': {'background': '#FFFFFF', 'text': '#101828', 'overlayOpacity': 1.0},
          })!;
      await _pumpPopup(tester, withoutOverlay);
      expect(find.byKey(PopupKeys.mediaOverlay), findsNothing);

      final withOverlay =
          PopupContent.tryParse({
            'version': 1,
            'layout': 'fullscreen',
            'size': 'lg',
            'title': 'Tinted fullscreen',
            'overlay': {'mode': 'solid', 'color': '#000000', 'opacity': 0.2},
          })!;
      await _pumpPopup(tester, withOverlay);
      expect(find.byKey(PopupKeys.mediaOverlay), findsOneWidget);
    },
  );

  testWidgets(
    'media-backed fullscreen and modal preserve image tapAction including video fallback',
    (tester) async {
      for (final layout in [PopupLayout.fullscreen, PopupLayout.modal]) {
        VoidCallback? triggerError;
        final content =
            PopupContent.tryParse({
              'version': 1,
              'layout': layout.name,
              'size': 'lg',
              'image': {
                'url': 'gradient:#101828,#7F56D9',
                'tapAction': {'type': 'deeplink', 'value': 'app://promo'},
              },
              'video': {'url': 'https://cdn.example/clip.mp4', 'loop': true, 'muted': true},
              'fullscreenBackground': 'image',
              'contentLevel': 4,
              'title': 'Tap me',
              'buttons': [
                {
                  'label': 'CTA',
                  'style': 'primary',
                  'action': {'type': 'dismiss'},
                },
              ],
            })!;

        final taps = await _pumpPopup(
          tester,
          content,
          videoBuilder: (context, video, {posterUrl, required onError}) {
            triggerError = onError;
            return const ColoredBox(key: ValueKey('fake_video'), color: Colors.blue);
          },
        );

        expect(find.byKey(PopupKeys.image), findsOneWidget);
        // Tap upper media area (above bottom-aligned contentLevel 4 text/button).
        final cardTopLeft = tester.getTopLeft(find.byKey(PopupKeys.card));
        await tester.tapAt(cardTopLeft + const Offset(100, 100));
        await tester.tap(find.byKey(PopupKeys.button(0)));
        await tester.tap(find.byKey(PopupKeys.close));
        expect(taps, ['image', 'button 0', 'close'], reason: '${layout.name} with video');

        // After video error falls back to still image, image tap still fires.
        taps.clear();
        triggerError!();
        await tester.pump();
        expect(find.byType(PopupImageView), findsOneWidget);
        await tester.tapAt(cardTopLeft + const Offset(100, 100));
        expect(taps, ['image'], reason: '${layout.name} after video fallback');
      }
    },
  );

  testWidgets('PopupVideoPlayer keeps poster until first frame and falls back on startup timeout', (
    tester,
  ) async {
    final cache = _fakeCache({'https://cdn.example/poster.png': _samplePngBytes});
    await cache.load('https://cdn.example/poster.png');

    late _FakeVideoPlayerController fakeController;
    var errors = 0;

    await tester.pumpWidget(
      MaterialApp(
        home: PopupVideoPlayer(
          video: const PopupVideo(url: 'https://cdn.example/clip.mp4'),
          posterUrl: 'https://cdn.example/poster.png',
          images: cache,
          placeholder: Colors.white,
          startupTimeout: const Duration(seconds: 5),
          controllerFactory: (_) {
            fakeController = _FakeVideoPlayerController();
            return fakeController;
          },
          onError: () => errors++,
        ),
      ),
    );
    await tester.pump();

    // Initialized and play() called, but position is still 0 (buffering): poster stays on top.
    expect(fakeController.playCalls, 1);
    expect(find.byType(PopupImageView), findsOneWidget);
    expect(errors, 0);

    // First frame arrives (playing, not buffering, playhead past reveal threshold).
    fakeController.emitFirstFrame();
    await tester.pump();
    expect(find.byType(PopupImageView), findsNothing);
    expect(errors, 0);

    // Advance past startupTimeout: timer was cancelled, so no error fires.
    await tester.pump(const Duration(seconds: 13));
    expect(errors, 0);

    // Second instance that stalls at position 0 triggers onError after startupTimeout.
    var timeoutErrors = 0;
    late _FakeVideoPlayerController stalledController;
    await tester.pumpWidget(
      MaterialApp(
        home: PopupVideoPlayer(
          key: const ValueKey('stalled'),
          video: const PopupVideo(url: 'https://cdn.example/stalled.mp4'),
          posterUrl: 'https://cdn.example/poster.png',
          images: cache,
          placeholder: Colors.white,
          startupTimeout: const Duration(seconds: 5),
          controllerFactory: (_) {
            stalledController = _FakeVideoPlayerController();
            return stalledController;
          },
          onError: () => timeoutErrors++,
        ),
      ),
    );
    await tester.pump();
    expect(find.byType(PopupImageView), findsOneWidget);
    expect(timeoutErrors, 0);

    await tester.pump(const Duration(seconds: 11));
    await tester.pump();
    expect(timeoutErrors, 1);
    expect(stalledController.disposed, isTrue);

    // Short non-looping clip that completes before any playing-position notification still
    // clears the poster and cancels the startup timeout without reporting an error.
    var shortClipErrors = 0;
    late _FakeVideoPlayerController shortController;
    await tester.pumpWidget(
      MaterialApp(
        home: PopupVideoPlayer(
          key: const ValueKey('short-completed'),
          video: const PopupVideo(url: 'https://cdn.example/short.mp4', loop: false),
          posterUrl: 'https://cdn.example/poster.png',
          images: cache,
          placeholder: Colors.white,
          startupTimeout: const Duration(seconds: 5),
          controllerFactory: (_) {
            shortController = _FakeVideoPlayerController();
            return shortController;
          },
          onError: () => shortClipErrors++,
        ),
      ),
    );
    await tester.pump();
    expect(find.byType(PopupImageView), findsOneWidget);

    shortController.value = shortController.value.copyWith(
      isPlaying: false,
      isBuffering: false,
      isCompleted: true,
      position: shortController.value.duration,
    );
    await tester.pump();
    expect(find.byType(PopupImageView), findsNothing);

    await tester.pump(const Duration(seconds: 13));
    expect(shortClipErrors, 0);
  });

  testWidgets('PopupVideoPlayer defers autoplay when backgrounded during initialize', (
    tester,
  ) async {
    final initCompleter = Completer<void>();
    late _FakeVideoPlayerController controller;

    await tester.pumpWidget(
      MaterialApp(
        home: PopupVideoPlayer(
          video: const PopupVideo(url: 'https://cdn.example/clip.mp4', loop: false),
          placeholder: Colors.white,
          startupTimeout: const Duration(seconds: 5),
          controllerFactory: (_) {
            controller = _FakeVideoPlayerController(initCompleter: initCompleter);
            return controller;
          },
          onError: () {},
        ),
      ),
    );

    // Background the app before initialize() finishes.
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    initCompleter.complete();
    await tester.pump();
    expect(controller.playCalls, 0);

    // Resuming starts playback.
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    expect(controller.playCalls, 1);

    // Backgrounding while rebuffering (isPlaying == false, not completed) still resumes on return.
    controller.value = controller.value.copyWith(
      isPlaying: false,
      isBuffering: true,
      position: const Duration(seconds: 1),
    );
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    expect(controller.playCalls, 2);

    // Once a non-looping clip finishes, backgrounding and resuming must not restart it.
    controller.value = controller.value.copyWith(
      isPlaying: false,
      isBuffering: false,
      isCompleted: true,
      position: controller.value.duration,
    );
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    expect(controller.playCalls, 2);
  });

  testWidgets('PopupMediaView skips gradient fallback as posterUrl when video has no posterUrl', (
    tester,
  ) async {
    String? receivedPoster = 'sentinel';
    await tester.pumpWidget(
      MaterialApp(
        home: PopupMediaView(
          video: const PopupVideo(url: 'https://cdn.example/clip.mp4'),
          image: const PopupImage(url: 'gradient:#101828,#7F56D9'),
          placeholder: Colors.white,
          videoBuilder: (context, video, {posterUrl, required onError}) {
            receivedPoster = posterUrl;
            return const SizedBox.expand();
          },
        ),
      ),
    );
    expect(receivedPoster, isNull);
  });

  testWidgets('video without posterUrl shows fallback image while loading and on error', (
    tester,
  ) async {
    final cache = _fakeCache({'https://cdn.example/fallback.png': _samplePngBytes});
    await cache.load('https://cdn.example/fallback.png');
    final controller = _FakeVideoPlayerController();
    VoidCallback? reportError;
    String? receivedPoster;

    await tester.pumpWidget(
      MaterialApp(
        home: PopupMediaView(
          video: const PopupVideo(url: 'https://cdn.example/clip.mp4'),
          image: const PopupImage(url: 'https://cdn.example/fallback.png'),
          images: cache,
          placeholder: Colors.white,
          videoBuilder: (context, video, {posterUrl, required onError}) {
            reportError = onError;
            receivedPoster = posterUrl;
            return PopupVideoPlayer(
              video: video,
              posterUrl: posterUrl,
              fallbackImage: const PopupImage(url: 'https://cdn.example/fallback.png'),
              images: cache,
              placeholder: Colors.white,
              startupTimeout: const Duration(seconds: 5),
              controllerFactory: (_) => controller,
              onError: onError,
            );
          },
        ),
      ),
    );
    await tester.pump();

    // While video is loading without an explicit posterUrl, fallback image is shown as poster.
    expect(receivedPoster, 'https://cdn.example/fallback.png');
    expect(find.byType(PopupImageView), findsOneWidget);
    expect(find.byType(Image), findsOneWidget);

    // Once video reports an error, PopupMediaView keeps showing the fallback still image.
    reportError!();
    await tester.pump();
    expect(find.byType(PopupImageView), findsOneWidget);
    expect(find.byType(Image), findsOneWidget);
  });

  testWidgets('PopupVideoPlayer retains fallback image while a separate poster loads or fails', (
    tester,
  ) async {
    final cache = _fakeCache({'https://cdn.example/fallback.png': _samplePngBytes});
    await cache.load('https://cdn.example/fallback.png');

    await tester.pumpWidget(
      MaterialApp(
        home: PopupVideoPlayer(
          video: const PopupVideo(
            url: 'https://cdn.example/clip.mp4',
            posterUrl: 'https://cdn.example/missing-poster.png',
          ),
          posterUrl: 'https://cdn.example/missing-poster.png',
          fallbackImage: const PopupImage(url: 'https://cdn.example/fallback.png'),
          images: cache,
          placeholder: Colors.white,
          startupTimeout: const Duration(seconds: 5),
          controllerFactory: (_) => _FakeVideoPlayerController(),
          onError: () {},
        ),
      ),
    );
    await tester.pumpAndSettle();

    // Missing poster stays transparent while the cached fallback image remains rendered.
    expect(find.byType(PopupImageView), findsNWidgets(2));
    expect(find.byType(Image), findsOneWidget);
  });

  testWidgets('fullscreen honors close.show: false', (tester) async {
    final content =
        PopupContent.tryParse({
          'version': 1,
          'layout': 'fullscreen',
          'size': 'lg',
          'title': 'No close button',
          'close': {'show': false},
        })!;
    await _pumpPopup(tester, content);
    expect(find.byKey(PopupKeys.close), findsNothing);
  });

  testWidgets('migrated media-only modal hides title and buttons but keeps cover media', (
    tester,
  ) async {
    final content =
        PopupContent.tryParse({
          'version': 1,
          'layout': 'modal',
          'size': 'md',
          'showTextAndButtons': false,
          'mediaPlacement': 'background',
          'fullscreenBackground': 'image',
          'image': {'url': 'gradient:#101828,#7F56D9'},
          'title': 'Should not show',
          'buttons': [
            {
              'label': 'CTA',
              'style': 'primary',
              'action': {'type': 'dismiss'},
            },
          ],
          'overlay': {'mode': 'solid', 'color': '#000000', 'opacity': 0},
        })!;
    await _pumpPopup(tester, content);
    expect(find.byKey(PopupKeys.modalCoverMedia), findsOneWidget);
    expect(find.text('Should not show'), findsNothing);
    expect(find.byKey(PopupKeys.button(0)), findsNothing);
  });

  testWidgets('media modal without explicit overlay renders default contrast overlay', (
    tester,
  ) async {
    final content =
        PopupContent.tryParse({
          'version': 1,
          'layout': 'modal',
          'size': 'md',
          'mediaPlacement': 'background',
          'image': {'url': 'gradient:#FFFFFF,#FFFFFF'},
          'title': 'White image modal',
          'theme': {
            'background': '#FFFFFF',
            'text': '#101828',
            'primary': '#7F56D9',
            'overlayOpacity': 0.5,
          },
        })!;
    await _pumpPopup(tester, content);
    expect(find.byType(PopupMediaView), findsOneWidget);
    expect(find.byKey(PopupKeys.mediaOverlay), findsOneWidget);
  });

  testWidgets('modal fullscreenBackground color paints theme only despite video in payload', (
    tester,
  ) async {
    final content =
        PopupContent.tryParse({
          'version': 1,
          'layout': 'modal',
          'size': 'lg',
          'title': 'FELIZ CUMPLEAÑOS {{first_name}}',
          'mediaPlacement': 'background',
          'fullscreenBackground': 'color',
          'theme': {'background': '#A73535', 'text': '#FFFFFF', 'primary': '#009E40'},
          'video': {
            'url': 'https://cdn.example/prev-clip.mp4',
            'loop': true,
            'muted': true,
          },
          'overlay': {'mode': 'gradient', 'opacity': 0.3},
        })!;
    await _pumpPopup(tester, content);
    expect(find.byKey(PopupKeys.modalCoverMedia), findsNothing);
    expect(find.byKey(PopupKeys.videoPlayer(content.video!.url)), findsNothing);
    expect(find.byType(PopupMediaView), findsNothing);
    expect(find.text('FELIZ CUMPLEAÑOS {{first_name}}'), findsOneWidget);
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

class _FakeVideoPlayerController extends ValueNotifier<VideoPlayerValue>
    implements VideoPlayerController {
  _FakeVideoPlayerController({this.initCompleter}) : super(const VideoPlayerValue.uninitialized());

  final Completer<void>? initCompleter;
  int playCalls = 0;
  bool disposed = false;

  @override
  Future<void> initialize() async {
    if (initCompleter != null) {
      await initCompleter!.future;
    }
    value = const VideoPlayerValue(
      duration: Duration(seconds: 10),
      size: Size(640, 360),
      isInitialized: true,
      isBuffering: true,
    );
  }

  @override
  Future<void> setVolume(double volume) async {
    value = value.copyWith(volume: volume);
  }

  @override
  Future<void> setLooping(bool looping) async {
    value = value.copyWith(isLooping: looping);
  }

  @override
  Future<void> play() async {
    playCalls++;
    value = value.copyWith(isPlaying: true);
  }

  @override
  Future<void> pause() async {
    value = value.copyWith(isPlaying: false);
  }

  void emitFirstFrame() {
    value = value.copyWith(
      isInitialized: true,
      isPlaying: true,
      isBuffering: false,
      position: const Duration(milliseconds: 100),
    );
  }

  @override
  Future<void> dispose() async {
    disposed = true;
    super.dispose();
  }

  @override
  int get playerId => VideoPlayerController.kUninitializedPlayerId;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
