import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:wakelock_plus/wakelock_plus.dart';

import '../diagnostics/event_log.dart';
import 'call_manager.dart';

/// Keeps the screen on (Android, desktop, and browsers with the Screen Wake
/// Lock API). Failures are logged, not raised: a screen that dims is a
/// nuisance, not a broken call.
abstract interface class ScreenAwake {
  Future<void> keepOn(bool on);
}

/// The screen-on control for this device. On Android the window flag is set
/// through the app's own channel; elsewhere the wake lock plugin does it. Not
/// on web: a browser on Android reports the Android platform too.
ScreenAwake defaultScreenAwake() =>
    !kIsWeb && defaultTargetPlatform == TargetPlatform.android
    ? AndroidWindowScreenAwake()
    : WakelockScreenAwake();

class WakelockScreenAwake implements ScreenAwake {
  WakelockScreenAwake();

  /// While on: the system drops the lock when the app leaves the screen (a
  /// browser tab is hidden, an Android activity is recreated), so it is
  /// taken again each time the app comes back.
  AppLifecycleListener? _returns;

  @override
  Future<void> keepOn(bool on) async {
    _returns?.dispose();
    _returns = on ? AppLifecycleListener(onResume: () => _toggle(true)) : null;
    await _toggle(on);
  }

  static Future<void> _toggle(bool on) async {
    try {
      await WakelockPlus.toggle(enable: on);
    } catch (e) {
      EventLog.instance.add('screen wake lock failed: $e');
    }
  }
}

/// Android: sets the window's `FLAG_KEEP_SCREEN_ON` through the app's channel
/// (Bridge.kt), without the wake lock plugin. The flag applies to the window in
/// front, so it is set again on every resume, as the wake lock is.
class AndroidWindowScreenAwake implements ScreenAwake {
  AndroidWindowScreenAwake({MethodChannel? channel})
    : _channel = channel ?? const MethodChannel('sotto/android');

  final MethodChannel _channel;
  AppLifecycleListener? _returns;

  @override
  Future<void> keepOn(bool on) async {
    _returns?.dispose();
    _returns = on ? AppLifecycleListener(onResume: () => _set(true)) : null;
    await _set(on);
  }

  Future<void> _set(bool on) async {
    try {
      final applied = await _channel.invokeMethod<bool>('keepScreenOn', {
        'on': on,
      });
      if (on && applied != true) {
        EventLog.instance.add('screen keep-on not applied: no window');
      }
    } catch (e) {
      EventLog.instance.add('screen keep-on failed: $e');
    }
  }
}

/// Video calls keep the screen on, from ringing to hanging up: nobody
/// touches the screen while watching, and it must not dim or lock. Voice
/// calls don't (the phone is at the ear).
class VideoCallScreen {
  VideoCallScreen(this._screen);

  final ScreenAwake _screen;
  bool _keptOn = false;

  bool get keptOn => _keptOn;

  void update(CallState call) => _set(call.active && call.video);

  void release() => _set(false);

  void _set(bool on) {
    if (on == _keptOn) return;
    _keptOn = on;
    unawaited(_screen.keepOn(on));
  }
}
