import 'dart:async';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:video_player/video_player.dart';

import '../log.dart';
import '../model/popup_content.dart';
import 'popup_image_cache.dart';

/// Builds the video playback widget for [video]. Defaults to [PopupVideoPlayer] backed by
/// `video_player`. Tests can inject a fake builder to verify playback and error-fallback states
/// without platform channels or network access.
typedef PopupVideoBuilder =
    Widget Function(
      BuildContext context,
      PopupVideo video, {
      String? posterUrl,
      required VoidCallback onError,
    });

/// `PopupImage`: `gradient:#a,#b` draws a 135° gradient, anything else is loaded through the
/// cache and drawn with `object-cover`. Animated GIFs are decoded and animated natively by
/// Flutter's `Image.memory` / `Image.network`.
class PopupImageView extends StatelessWidget {
  const PopupImageView({
    super.key,
    required this.image,
    this.images,
    required this.placeholder,
    this.transparentPlaceholder = false,
    this.transparentPlaceholderWhileLoading = false,
  });

  final PopupImage image;
  final PopupImageCache? images;

  /// The pop-up's text colour; the empty image area is a faint wash of it.
  final Color placeholder;

  /// When true, renders nothing while loading or on error so an underlying fallback stays visible.
  final bool transparentPlaceholder;

  /// When true, shows no tinted placeholder while bytes load (poster under an in-flight video).
  final bool transparentPlaceholderWhileLoading;

  @override
  Widget build(BuildContext context) {
    final Widget child;
    if (image.isGradient) {
      child = DecoratedBox(
        decoration: BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: image.gradientColors,
          ),
        ),
        child: const SizedBox.expand(),
      );
    } else {
      child = _bitmap();
    }
    return Semantics(image: true, label: image.alt, excludeSemantics: true, child: child);
  }

  Widget _bitmap() {
    final Widget loadingEmpty =
        transparentPlaceholder || transparentPlaceholderWhileLoading
            ? const SizedBox.shrink()
            : ColoredBox(
              color: placeholder.withValues(alpha: 0.08),
              child: const SizedBox.expand(),
            );
    final Widget errorEmpty =
        transparentPlaceholder
            ? const SizedBox.shrink()
            : ColoredBox(
              color: placeholder.withValues(alpha: 0.08),
              child: const SizedBox.expand(),
            );
    Widget draw(Uint8List? bytes) =>
        bytes == null
            ? loadingEmpty
            : Image.memory(
              bytes,
              fit: BoxFit.cover,
              gaplessPlayback: true,
              errorBuilder: (_, __, ___) => errorEmpty,
            );
    final cache = images;
    if (cache == null) {
      return Image.network(
        image.url,
        fit: BoxFit.cover,
        gaplessPlayback: true,
        errorBuilder: (_, __, ___) => errorEmpty,
        loadingBuilder:
            transparentPlaceholderWhileLoading
                ? (context, child, progress) =>
                    progress == null ? child : loadingEmpty
                : null,
      );
    }
    final ready = cache.peek(image.url);
    if (ready != null) return SizedBox.expand(child: draw(ready));
    return FutureBuilder(
      future: cache.load(image.url),
      builder: (context, snapshot) => SizedBox.expand(child: draw(snapshot.data)),
    );
  }
}

/// Autoplaying, muted, looping MP4 video player backed by `video_player`. Keeps [posterUrl]
/// visible until playback produces its first frame, falls back via [onError] if initialization
/// or playback fails or does not produce a frame within [startupTimeout], pauses when the app
/// backgrounds, and disposes the controller on close.
class PopupVideoPlayer extends StatefulWidget {
  const PopupVideoPlayer({
    super.key,
    required this.video,
    this.posterUrl,
    this.fallbackImage,
    this.images,
    required this.placeholder,
    required this.onError,
    this.startupTimeout = defaultStartupTimeout,
    this.controllerFactory,
  });

  static const Duration defaultStartupTimeout = Duration(seconds: 12);

  final PopupVideo video;
  final String? posterUrl;
  final PopupImage? fallbackImage;
  final PopupImageCache? images;
  final Color placeholder;
  final VoidCallback onError;
  final Duration startupTimeout;

  /// Optional controller factory for tests; defaults to `VideoPlayerController.networkUrl`.
  final VideoPlayerController Function(Uri uri)? controllerFactory;

  @override
  State<PopupVideoPlayer> createState() => _PopupVideoPlayerState();
}

class _PopupVideoPlayerState extends State<PopupVideoPlayer> with WidgetsBindingObserver {
  /// Minimum playhead advance before treating decoder output as real (not a blank surface).
  static const Duration _minPlayheadBeforeReveal = Duration(milliseconds: 80);
  static const Duration _posterHoldAfterReveal = Duration(milliseconds: 120);

  VideoPlayerController? _controller;
  Timer? _startupTimer;
  Timer? _posterHideTimer;
  Timer? _playbackRevealFallbackTimer;
  int _startupTimeouts = 0;
  bool _initialized = false;
  bool _hasFirstFrame = false;
  bool _hidePoster = false;
  bool _failed = false;
  bool _isForeground = true;
  bool _pausedByLifecycle = false;
  bool _deferredAutoplay = false;

  /// Pause only when the app leaves the foreground; `inactive` (dialogs, transitions) keeps playing.
  static bool _isForegroundState(AppLifecycleState? state) {
    if (state == null) return true;
    return switch (state) {
      AppLifecycleState.resumed || AppLifecycleState.inactive => true,
      AppLifecycleState.paused ||
      AppLifecycleState.detached ||
      AppLifecycleState.hidden => false,
    };
  }

  @override
  void initState() {
    super.initState();
    _isForeground = _isForegroundState(WidgetsBinding.instance.lifecycleState);
    WidgetsBinding.instance.addObserver(this);
    _startController();
  }

  @override
  void didUpdateWidget(covariant PopupVideoPlayer oldWidget) {
    super.didUpdateWidget(oldWidget);
    final posterChanged = oldWidget.posterUrl != widget.posterUrl;
    final fallbackChanged = oldWidget.fallbackImage?.url != widget.fallbackImage?.url;
    if (oldWidget.video.url != widget.video.url || oldWidget.video.loop != widget.video.loop) {
      _disposeController();
      _initialized = false;
      _resetPosterVisibility();
      _failed = false;
      _pausedByLifecycle = false;
      _deferredAutoplay = false;
      _startController();
    } else if (posterChanged || fallbackChanged) {
      // Opacity / thumbnail edits reload the poster only — do not hide the playing video.
      if (mounted) {
        setState(() {});
      }
    }
  }

  void _resetPosterVisibility() {
    _hasFirstFrame = false;
    _hidePoster = false;
    _posterHideTimer?.cancel();
    _posterHideTimer = null;
  }

  bool _isCompleted(VideoPlayerValue value) =>
      !widget.video.loop &&
      (value.isCompleted || (value.duration > Duration.zero && value.position >= value.duration));

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _isForeground = _isForegroundState(state);
    final controller = _controller;
    if (controller == null || _failed) return;
    if (_isForeground) {
      if (!_hasFirstFrame && _startupTimer == null) {
        _scheduleStartupTimeout(controller);
      }
      if (_initialized && (_deferredAutoplay || _pausedByLifecycle)) {
        _deferredAutoplay = false;
        _pausedByLifecycle = false;
        if (!controller.value.isPlaying && !_isCompleted(controller.value)) {
          unawaited(controller.play());
        }
      }
    } else {
      _startupTimer?.cancel();
      _startupTimer = null;
      if (_initialized && !_deferredAutoplay && !_isCompleted(controller.value)) {
        _pausedByLifecycle = true;
        unawaited(controller.pause());
      }
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _disposeController();
    super.dispose();
  }

  void _disposeController() {
    _startupTimer?.cancel();
    _startupTimer = null;
    _posterHideTimer?.cancel();
    _posterHideTimer = null;
    _playbackRevealFallbackTimer?.cancel();
    _playbackRevealFallbackTimer = null;
    final controller = _controller;
    _controller = null;
    if (controller == null) return;
    controller.removeListener(_onControllerUpdate);
    unawaited(controller.dispose());
  }

  void _scheduleStartupTimeout(VideoPlayerController controller) {
    _startupTimer?.cancel();
    _startupTimer = Timer(widget.startupTimeout, () {
      if (!mounted || _failed || _hasFirstFrame || !identical(_controller, controller)) return;
      final value = controller.value;
      if (value.isInitialized && value.position >= _minPlayheadBeforeReveal) {
        _revealVideo(controller);
        return;
      }
      if (_startupTimeouts < 1) {
        _startupTimeouts++;
        unawaited(controller.play().then((_) => _scheduleStartupTimeout(controller)));
        return;
      }
      _reportError('video startup timed out: ${widget.video.url}');
    });
  }

  void _startPlaybackRevealFallback(VideoPlayerController controller) {
    _playbackRevealFallbackTimer?.cancel();
    _playbackRevealFallbackTimer = Timer(const Duration(milliseconds: 700), () {
      if (!mounted || _failed || _hasFirstFrame || !identical(_controller, controller)) {
        return;
      }
      final value = controller.value;
      if (!value.isInitialized || value.size.width <= 0 || value.size.height <= 0) {
        return;
      }
      if (value.position >= _minPlayheadBeforeReveal) {
        _revealVideo(controller);
        return;
      }
      // Some Android builds report isPlaying before the playhead moves.
      if (value.isPlaying && !value.isBuffering) {
        _playbackRevealFallbackTimer = Timer(const Duration(seconds: 2), () {
          if (!mounted || _failed || _hasFirstFrame || !identical(_controller, controller)) {
            return;
          }
          final later = controller.value;
          if (later.isInitialized && later.isPlaying && !later.isBuffering) {
            _revealVideo(controller);
          }
        });
      }
    });
  }

  void _revealVideo(VideoPlayerController controller) {
    if (_hasFirstFrame || _failed) return;
    _startupTimer?.cancel();
    _startupTimer = null;
    _playbackRevealFallbackTimer?.cancel();
    _playbackRevealFallbackTimer = null;
    _posterHideTimer?.cancel();
    _posterHideTimer = null;
    if (!mounted) return;
    setState(() {
      _hasFirstFrame = true;
      _hidePoster = true;
    });
  }

  void _nudgePlayback(VideoPlayerController controller) {
    if (!_initialized || _failed || !_isForeground || _pausedByLifecycle) return;
    final value = controller.value;
    if (!value.isInitialized || value.hasError || _isCompleted(value)) return;
    if (!value.isPlaying && !value.isBuffering) {
      unawaited(controller.play());
    }
  }

  void _startController() {
    final uri = Uri.tryParse(widget.video.url);
    if (uri == null || !(uri.isScheme('https') || uri.isScheme('http'))) {
      _reportError('invalid video url: ${widget.video.url}');
      return;
    }
    final controller =
        widget.controllerFactory?.call(uri) ??
        VideoPlayerController.networkUrl(
          uri,
          videoPlayerOptions: VideoPlayerOptions(mixWithOthers: true),
        );
    _controller = controller;
    controller.addListener(_onControllerUpdate);
    if (_isForeground) {
      _scheduleStartupTimeout(controller);
    }
    unawaited(_initAndPlay(controller));
  }

  Future<void> _initAndPlay(VideoPlayerController controller) async {
    try {
      await controller.initialize();
      if (!mounted || _failed || !identical(_controller, controller)) return;
      await controller.setVolume(0);
      await controller.setLooping(widget.video.loop);
      if (!mounted || _failed || !identical(_controller, controller)) return;
      // Mount the VideoPlayer texture behind the poster so the platform surface can deliver its
      // first frame, while keeping the poster visible until playback actually advances.
      setState(() => _initialized = true);
      if (!_isForeground) {
        _deferredAutoplay = true;
        return;
      }
      await controller.play();
      if (mounted && !_failed && identical(_controller, controller)) {
        _startPlaybackRevealFallback(controller);
        _checkFirstFrame(controller);
      }
    } catch (error) {
      if (!identical(_controller, controller)) return;
      _reportError('video failed: ${widget.video.url} ($error)');
    }
  }

  void _onControllerUpdate() {
    final controller = _controller;
    if (controller == null || _failed) return;
    if (controller.value.hasError) {
      _reportError('video playback error: ${controller.value.errorDescription}');
      return;
    }
    _nudgePlayback(controller);
    _checkFirstFrame(controller);
  }

  void _checkFirstFrame(VideoPlayerController controller) {
    if (_hasFirstFrame || _failed) return;
    final value = controller.value;
    final hasDimensions = value.size.width > 0 && value.size.height > 0;
    if (!value.isInitialized || !hasDimensions) {
      return;
    }
    final advanced = value.position > Duration.zero && value.position >= _minPlayheadBeforeReveal;
    final played = value.isPlaying && advanced;
    final completed =
        value.isCompleted ||
        (value.duration > Duration.zero && value.position >= value.duration);
    if (played || completed) {
      _revealVideo(controller);
    }
  }

  void _reportError(String message) {
    if (_failed) return;
    _failed = true;
    _disposeController();
    inAppLog(message);
    if (!mounted) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) widget.onError();
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  String? get _fallbackImageAlt {
    final alt = widget.fallbackImage?.alt;
    if (alt == null || alt.isEmpty) return null;
    return alt;
  }

  /// Keeps [PopupImage.alt] on screen readers while the poster or video texture is shown.
  Widget _withFallbackImageSemantics(Widget child) {
    final label = _fallbackImageAlt;
    if (label == null) return child;
    return Semantics(image: true, label: label, excludeSemantics: true, child: child);
  }

  Widget _poster() {
    final url = widget.posterUrl;
    final fallback = widget.fallbackImage;
    final hasPoster = url != null && url.isNotEmpty;
    if (hasPoster && fallback != null && url != fallback.url) {
      return Stack(
        fit: StackFit.expand,
        children: [
          PopupImageView(image: fallback, images: widget.images, placeholder: widget.placeholder),
          PopupImageView(
            image: PopupImage(url: url),
            images: widget.images,
            placeholder: widget.placeholder,
            transparentPlaceholder: true,
          ),
        ],
      );
    }
    if (hasPoster) {
      return PopupImageView(
        image: PopupImage(url: url, alt: fallback?.alt ?? ''),
        images: widget.images,
        placeholder: widget.placeholder,
        transparentPlaceholderWhileLoading: true,
      );
    }
    if (fallback != null) {
      return PopupImageView(
        image: fallback,
        images: widget.images,
        placeholder: widget.placeholder,
      );
    }
    return ColoredBox(
      color: widget.placeholder.withValues(alpha: 0.08),
      child: const SizedBox.expand(),
    );
  }

  @override
  Widget build(BuildContext context) {
    final controller = _controller;
    if (!_initialized || controller == null) {
      return _withFallbackImageSemantics(_poster());
    }
    final size = controller.value.size;
    final width = size.width > 0 ? size.width : 16.0;
    final height = size.height > 0 ? size.height : 9.0;
    final videoWidget = ClipRect(
      child: FittedBox(
        fit: BoxFit.cover,
        clipBehavior: Clip.hardEdge,
        child: SizedBox(width: width, height: height, child: VideoPlayer(controller)),
      ),
    );
    return _withFallbackImageSemantics(
      Stack(
        fit: StackFit.expand,
        children: [
          Opacity(opacity: _hasFirstFrame ? 1 : 0, child: videoWidget),
          if (!_hidePoster) IgnorePointer(child: _poster()),
        ],
      ),
    );
  }
}

/// Renders an autoplaying muted looping MP4 video when [video] is set, falling back to [image]
/// (still image, animated GIF, or `gradient:`) on playback error or when no video is present.
class PopupMediaView extends StatefulWidget {
  const PopupMediaView({
    super.key,
    this.video,
    this.image,
    this.images,
    required this.placeholder,
    this.videoBuilder,
    this.videoKey,
  });

  final PopupVideo? video;
  final PopupImage? image;
  final PopupImageCache? images;
  final Color placeholder;
  final PopupVideoBuilder? videoBuilder;
  final Key? videoKey;

  @override
  State<PopupMediaView> createState() => _PopupMediaViewState();
}

class _PopupMediaViewState extends State<PopupMediaView> {
  bool _hasVideoError = false;

  @override
  void didUpdateWidget(covariant PopupMediaView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.video?.url != widget.video?.url) {
      _hasVideoError = false;
    }
  }

  String? get _posterUrl {
    final poster = widget.video?.posterUrl;
    if (poster != null && poster.isNotEmpty) return poster;
    final img = widget.image;
    if (img != null && !img.isGradient && img.url.isNotEmpty) return img.url;
    return null;
  }

  void _handleVideoError() {
    if (!mounted || _hasVideoError) return;
    inAppLog('video pop-up falling back to poster still');
    setState(() => _hasVideoError = true);
  }

  @override
  Widget build(BuildContext context) {
    final video = widget.video;
    if (video != null && !_hasVideoError) {
      final posterUrl = _posterUrl;
      final fallbackStill = widget.image;
      final stillDistinctFromPoster =
          fallbackStill != null &&
          (posterUrl == null || fallbackStill.url != posterUrl);
      final builder = widget.videoBuilder;
      final child =
          builder != null
              ? builder(context, video, posterUrl: posterUrl, onError: _handleVideoError)
              : PopupVideoPlayer(
                video: video,
                posterUrl: posterUrl,
                fallbackImage: stillDistinctFromPoster ? fallbackStill : null,
                images: widget.images,
                placeholder: widget.placeholder,
                onError: _handleVideoError,
              );
      return KeyedSubtree(key: widget.videoKey, child: SizedBox.expand(child: child));
    }

    final image = widget.image;
    if (image != null) {
      return SizedBox.expand(
        child: PopupImageView(image: image, images: widget.images, placeholder: widget.placeholder),
      );
    }

    final posterStill = _posterUrl;
    if (posterStill != null) {
      return SizedBox.expand(
        child: PopupImageView(
          image: PopupImage(url: posterStill),
          images: widget.images,
          placeholder: widget.placeholder,
        ),
      );
    }

    return ColoredBox(color: widget.placeholder, child: const SizedBox.expand());
  }
}

/// Renders a [PopupOverlay] (solid colour or linear gradient from structured fields or `css`) at
/// the effective opacity (`overlay.opacity ?? fallbackOpacity`), ignoring pointer events.
class PopupOverlayLayer extends StatelessWidget {
  const PopupOverlayLayer({super.key, required this.overlay, required this.fallbackOpacity});

  final PopupOverlay overlay;
  final double fallbackOpacity;

  static final RegExp _anglePattern = RegExp(r'(-?\d+(?:\.\d+)?)deg', caseSensitive: false);
  static final RegExp _cssColorTokenPattern = RegExp(
    r'rgba?\([^)]+\)|#[0-9a-fA-F]{3,8}|\btransparent\b',
    caseSensitive: false,
  );

  ({PopupOverlayMode mode, List<Color> colors, double angle}) _resolveOverlay() {
    final css = overlay.css?.trim();
    if (css != null && css.isNotEmpty) {
      if (css.toLowerCase().contains('gradient')) {
        final parsedColors =
            _cssColorTokenPattern
                .allMatches(css)
                .map((m) => parsePopupOverlayColor(m.group(0)))
                .whereType<Color>()
                .toList();
        if (parsedColors.length >= 2) {
          final angleMatch = _anglePattern.firstMatch(css);
          final parsedAngle = angleMatch != null ? double.tryParse(angleMatch.group(1)!) : null;
          return (
            mode: PopupOverlayMode.gradient,
            colors: parsedColors,
            angle: parsedAngle ?? overlay.angle,
          );
        }
      } else {
        final parsedSolid = parsePopupOverlayColor(css);
        if (parsedSolid != null) {
          return (mode: PopupOverlayMode.solid, colors: [parsedSolid], angle: overlay.angle);
        }
      }
    }
    return (
      mode: overlay.mode,
      colors:
          overlay.mode == PopupOverlayMode.gradient
              ? [overlay.color, overlay.endColor ?? const Color(0x00000000)]
              : [overlay.color],
      angle: overlay.angle,
    );
  }

  static double effectiveOpacity(PopupOverlay overlay, double fallbackOpacity) =>
      (overlay.opacity ?? fallbackOpacity).clamp(0.0, 1.0);

  @override
  Widget build(BuildContext context) {
    final opacity = effectiveOpacity(overlay, fallbackOpacity);
    if (opacity <= 0) {
      return const SizedBox.shrink();
    }
    final resolved = _resolveOverlay();
    final Widget fill;
    if (resolved.mode == PopupOverlayMode.gradient && resolved.colors.length >= 2) {
      final radians = resolved.angle * math.pi / 180.0;
      final dx = math.sin(radians);
      final dy = -math.cos(radians);
      fill = LayoutBuilder(
        builder: (context, constraints) {
          final w = constraints.maxWidth;
          final h = constraints.maxHeight;
          final double ax;
          final double ay;
          if (w.isFinite && h.isFinite && w > 0 && h > 0) {
            // CSS linear-gradient line length so the rendered angle matches `overlay.angle` on
            // non-square surfaces.
            final extent = w * dx.abs() + h * dy.abs();
            ax = extent * dx / w;
            ay = extent * dy / h;
          } else {
            ax = dx;
            ay = dy;
          }
          return DecoratedBox(
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment(-ax, -ay),
                end: Alignment(ax, ay),
                colors: resolved.colors,
              ),
            ),
            child: const SizedBox.expand(),
          );
        },
      );
    } else {
      fill = ColoredBox(color: resolved.colors.first, child: const SizedBox.expand());
    }
    return IgnorePointer(child: Opacity(opacity: opacity, child: fill));
  }
}
