import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sotto/call/call_manager.dart';
import 'package:sotto/call/screen_awake.dart';
import 'package:sotto/diagnostics/event_log.dart';

class _Screen implements ScreenAwake {
  final changes = <bool>[];

  @override
  Future<void> keepOn(bool on) async => changes.add(on);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('a video call keeps the screen on until it ends', () {
    final screen = _Screen();
    final keeper = VideoCallScreen(screen);
    keeper.update(CallState.idle);
    expect(screen.changes, isEmpty);
    for (final phase in [
      CallPhase.calling,
      CallPhase.ringing,
      CallPhase.connecting,
      CallPhase.connected,
    ]) {
      keeper.update(CallState(phase: phase));
    }
    expect(screen.changes, [true], reason: 'turned on once');
    keeper.update(const CallState(phase: CallPhase.ended));
    expect(screen.changes, [true, false]);
    expect(keeper.keptOn, isFalse);
  });

  test('an incoming video call keeps it on; a voice call never does', () {
    final screen = _Screen();
    final keeper = VideoCallScreen(screen);
    keeper.update(const CallState(phase: CallPhase.connected, video: false));
    expect(screen.changes, isEmpty);
    keeper.update(const CallState(phase: CallPhase.incoming));
    expect(screen.changes, [true]);
    keeper.release();
    expect(screen.changes, [true, false]);
    keeper.release();
    expect(screen.changes, [true, false], reason: 'released once');
  });

  group('Android window flag', () {
    const channel = MethodChannel('sotto/android');
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

    tearDown(() => messenger.setMockMethodCallHandler(channel, null));

    test(
      'a video call sets and clears the flag through the app channel',
      () async {
        final calls = <MethodCall>[];
        messenger.setMockMethodCallHandler(channel, (call) async {
          calls.add(call);
          return true;
        });
        final keeper = VideoCallScreen(AndroidWindowScreenAwake());
        keeper.update(const CallState(phase: CallPhase.connected));
        keeper.release();
        await pumpEventQueue();
        expect(calls.map((c) => c.method), everyElement('keepScreenOn'));
        expect(calls.map((c) => c.arguments), [
          {'on': true},
          {'on': false},
        ]);
      },
    );

    test('a failing channel is logged, not raised', () async {
      EventLog.instance.clear();
      // No handler is set, so the channel throws MissingPluginException.
      await AndroidWindowScreenAwake().keepOn(true);
      expect(
        EventLog.instance.entries.any(
          (e) => e.event.startsWith('screen keep-on failed'),
        ),
        isTrue,
      );
    });
  });
}
