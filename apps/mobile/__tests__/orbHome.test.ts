// Orb Home: persisted appearance preference, drag thresholds, center cancel
// zone, short-Kiss discard, AppState cleanup and Settings/Home integration.
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  __resetSecureStore,
  getItemAsync,
} from '../__mocks__/expo-secure-store';
import {
  DEFAULT_PREFERENCES,
  normalizePreferences,
  preferences,
  PREFS_KEY,
} from '../src/services/preferences';
import type { HomeStyle } from '../src/services/preferences';
import {
  ORB_ACTIVATION_PX,
  ORB_CANCEL_ZONE_PX,
  ORB_HINT_MS,
  ORB_UNDO_MS,
  OrbGestureController,
  abortOrbOnBackground,
  classifyOrbDrag,
  isOrbCancelZone,
  resolveOrbKissOutcome,
  shouldDiscardShortKiss,
} from '../src/services/orbGesture';
import { createShakeToPlayGate } from '../src/services/shakeToPlay';

describe('Home style preference', () => {
  beforeEach(() => {
    __resetSecureStore();
    preferences.__resetForTests();
  });

  test('defaults to classic and normalizes unknown values to classic', () => {
    expect(DEFAULT_PREFERENCES.homeStyle).toBe('classic');
    expect(preferences.get().homeStyle).toBe('classic');
    expect(normalizePreferences(null).homeStyle).toBe('classic');
    expect(normalizePreferences({ homeStyle: 'bogus' }).homeStyle).toBe('classic');
    expect(normalizePreferences({ homeStyle: 'orb' }).homeStyle).toBe('orb');
    expect(normalizePreferences({ homeStyle: 'classic' }).homeStyle).toBe('classic');
  });

  test('persists orb in SecureStore and reloads it cleanly', async () => {
    await preferences.load();
    const updated = await preferences.update({ homeStyle: 'orb' as HomeStyle });
    expect(updated.homeStyle).toBe('orb');
    const raw = await getItemAsync(PREFS_KEY);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw as string).homeStyle).toBe('orb');

    preferences.__resetForTests();
    expect(preferences.get().homeStyle).toBe('classic');
    const reloaded = await preferences.load();
    expect(reloaded.homeStyle).toBe('orb');

    await preferences.update({ homeStyle: 'classic' });
    preferences.__resetForTests();
    expect((await preferences.load()).homeStyle).toBe('classic');
  });
});

describe('Orb gesture thresholds and cancel zone', () => {
  test('thresholds are exactly 64 px in each direction', () => {
    expect(ORB_ACTIVATION_PX).toBe(64);
    expect(ORB_CANCEL_ZONE_PX).toBe(24);
    expect(classifyOrbDrag(0)).toBe('none');
    expect(classifyOrbDrag(63.9)).toBe('none');
    expect(classifyOrbDrag(-63.9)).toBe('none');
    expect(classifyOrbDrag(ORB_ACTIVATION_PX)).toBe('kiss');
    expect(classifyOrbDrag(ORB_ACTIVATION_PX + 40)).toBe('kiss');
    expect(classifyOrbDrag(-ORB_ACTIVATION_PX)).toBe('moment');
    expect(classifyOrbDrag(-ORB_ACTIVATION_PX - 40)).toBe('moment');
    expect(classifyOrbDrag(Number.NaN)).toBe('none');
  });

  test('drag below threshold does nothing; +64 starts Kiss and -64 opens Moment', () => {
    const below = new OrbGestureController();
    expect(below.onGrant(0)).toEqual({ type: 'none' });
    expect(below.onMove(0, 63)).toEqual({ type: 'none' });
    expect(below.onMove(0, -63)).toEqual({ type: 'none' });
    expect(below.onRelease(100)).toEqual({ type: 'springBack' });
    expect(below.snapshot.phase).toBe('idle');

    const kiss = new OrbGestureController();
    kiss.onGrant(0);
    expect(kiss.onMove(0, 64)).toEqual({ type: 'startKiss' });
    expect(kiss.snapshot.phase).toBe('recording');
    expect(kiss.onMove(0, 90)).toEqual({ type: 'none' });
    expect(kiss.onRelease(1_000)).toEqual({ type: 'releaseKiss', cancelled: false });

    const moment = new OrbGestureController();
    moment.onGrant(0);
    expect(moment.onMove(0, -64)).toEqual({ type: 'openMoment' });
    expect(moment.snapshot.phase).toBe('moment');
    expect(moment.onRelease(1_000)).toEqual({ type: 'springBack' });
  });

  test('returning inside the <24 px center zone cancels recording on release', () => {
    const controller = new OrbGestureController();
    controller.onGrant(0);
    expect(controller.onMove(0, 70)).toEqual({ type: 'startKiss' });
    expect(controller.onMove(0, 25)).toEqual({ type: 'none' });
    expect(isOrbCancelZone(24)).toBe(false);
    expect(isOrbCancelZone(23.9)).toBe(true);
    expect(controller.onMove(0, 10)).toEqual({ type: 'cancelKiss' });
    expect(controller.snapshot.cancelRequested).toBe(true);
    // Further moves do not emit duplicate cancel transitions.
    expect(controller.onMove(0, 0)).toEqual({ type: 'none' });
    expect(controller.onRelease(900)).toEqual({ type: 'releaseKiss', cancelled: true });
    expect(controller.snapshot.phase).toBe('idle');

    // PanResponder termination/background abort also cancels an active recording.
    const terminated = new OrbGestureController();
    terminated.onGrant(0);
    expect(terminated.onMove(0, 80)).toEqual({ type: 'startKiss' });
    expect(terminated.onTerminate()).toEqual({ type: 'releaseKiss', cancelled: true });
    expect(terminated.snapshot.phase).toBe('idle');
  });

  test('quick tap bounces without starting a gesture action', () => {
    const controller = new OrbGestureController();
    controller.onGrant(1_000);
    expect(controller.onMove(0, 2)).toEqual({ type: 'none' });
    expect(controller.onRelease(1_120)).toEqual({ type: 'tap' });
  });

  test('Kiss under 0.5 s is discarded silently; 0.5 s and up is kept', () => {
    expect(shouldDiscardShortKiss(0)).toBe(true);
    expect(shouldDiscardShortKiss(499)).toBe(true);
    expect(shouldDiscardShortKiss(500)).toBe(false);
    expect(resolveOrbKissOutcome(499, false)).toBe('discard-short');
    expect(resolveOrbKissOutcome(500, false)).toBe('keep');
    expect(resolveOrbKissOutcome(3_000, true)).toBe('cancelled');
    expect(resolveOrbKissOutcome(3_000, false)).toBe('keep');
  });
});

describe('Orb AppState safety and Shake-to-Play gate', () => {
  test('backgrounding resets gesture and stops/discards an active recording', () => {
    const order: string[] = [];
    const stopAndDiscard = jest.fn(async () => {
      order.push('stop');
    });
    const resetGesture = jest.fn(() => {
      order.push('reset');
    });
    expect(
      abortOrbOnBackground({ isRecording: true, stopAndDiscard, resetGesture })
    ).toBe(true);
    expect(resetGesture).toHaveBeenCalledTimes(1);
    expect(stopAndDiscard).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['reset', 'stop']);

    // Not recording: still resets orb/gesture state but does not touch recorder.
    stopAndDiscard.mockClear();
    expect(
      abortOrbOnBackground({ isRecording: false, stopAndDiscard, resetGesture })
    ).toBe(false);
    expect(resetGesture).toHaveBeenCalledTimes(2);
    expect(stopAndDiscard).not.toHaveBeenCalled();

    // Native cleanup failures never escape the AppState listener.
    expect(() =>
      abortOrbOnBackground({
        isRecording: true,
        resetGesture: () => {
          throw new Error('state gone');
        },
        stopAndDiscard: () => {
          throw new Error('recorder gone');
        },
      })
    ).not.toThrow();
    expect(() =>
      abortOrbOnBackground({
        isRecording: true,
        resetGesture: () => undefined,
        stopAndDiscard: () => Promise.reject(new Error('async stop failed')),
      })
    ).not.toThrow();
  });

  test('Shake-to-Play is disabled while dragging or recording the Orb', () => {
    const gate = createShakeToPlayGate({ now: () => 0 });
    const base = {
      enabled: true,
      isForeground: true,
      isAppLocked: false,
      isCameraOpen: false,
    };
    expect(gate.handleAcceleration(0, 0, 30, { ...base, isOrbBusy: true }, 100)).toBe(false);
    expect(gate.handleAcceleration(0, 0, 30, { ...base, isOrbBusy: false }, 100)).toBe(true);
  });

  test('OrbHome and Settings/Home wiring use the required flows and copy', () => {
    const root = path.resolve(__dirname, '..');
    const orb = fs.readFileSync(path.join(root, 'src/screens/OrbHome.tsx'), 'utf8');
    const home = fs.readFileSync(path.join(root, 'src/screens/HomeScreen.tsx'), 'utf8');
    const settings = fs.readFileSync(path.join(root, 'src/screens/SettingsScreen.tsx'), 'utf8');
    const app = fs.readFileSync(path.join(root, 'App.tsx'), 'utf8');

    expect(orb).toContain('Pull up for Moment · Pull down for Kiss');
    expect(orb).toContain('ORB_HINT_MS');
    expect(orb).toContain('ORB_UNDO_MS');
    expect(orb).toContain('STRINGS.kissSent');
    expect(orb).toContain('hapticImpactLight');
    expect(orb).toContain('PhotoInstantSheet');
    expect(orb).toContain('useAudioRecorderState');
    expect(orb).toContain('abortOrbOnBackground');
    expect(orb).toContain('isOrbBusy');
    expect(orb).toContain("AppState.addEventListener('change'");
    expect(orb).toContain('runtime.deleteClip');
    expect(orb).toContain('runtime.recordClip');
    expect(orb).toContain('useTheme');

    expect(home).toContain("homeStyle === 'orb'");
    expect(home).toContain('<OrbHome');
    expect(home).toContain('setHomeStyle');
    expect(app).toContain('<HomeScreen onNavigate={(next) => setTab(next)} />');
    expect(settings).toContain('Home style');
    expect(settings).toContain("['classic', 'Classic']");
    expect(settings).toContain("['orb', 'Orb']");
    expect(ORB_HINT_MS).toBe(2_500);
    expect(ORB_UNDO_MS).toBe(3_000);
  });
});
