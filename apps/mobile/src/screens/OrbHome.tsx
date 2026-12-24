// Optional Orb Home: a minimalist full-screen canvas. Pull down past +64 px
// records a Kiss (voice note, 0.5–8.5 s bound, release to send with 3 s Undo);
// pull up past -64 px opens the existing Moments camera sheet. A quick tap
// gently bounces the orb and shows a 2.5 s gesture hint. Uses only React Native
// Animated + PanResponder and the active theme tokens.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  AppState,
  Easing,
  Linking,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { File } from 'expo-file-system';
import {
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
} from 'expo-audio';
import { Accelerometer } from 'expo-sensors';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { BRAND } from '../branding/brand.config';
import { STRINGS } from '../i18n/en';
import {
  PlaybackController,
  RECORDING_OPTIONS,
  UI_MAX_RECORD_MS,
} from '../services/audio';
import { clipFileUri, isPlayable, toPlayable } from '../utils/clips';
import { isCameraSheetOpen } from '../services/cameraSession';
import { runtime } from '../services/runtime';
import { preferences } from '../services/preferences';
import {
  createShakeToPlayGate,
  GRAVITY_EARTH,
  SHAKE_TOAST_MS,
  triggerShakeToPlay,
  type ShakeToastState,
} from '../services/shakeToPlay';
import {
  ORB_HINT_MS,
  ORB_UNDO_MS,
  OrbGestureController,
  abortOrbOnBackground,
  resolveOrbKissOutcome,
  type OrbTransition,
} from '../services/orbGesture';
import {
  ArshMark,
  ChevronDownIcon,
  ChevronUpIcon,
  HeartIcon,
  SettingsIcon,
  VaultIcon,
} from '../components/Icons';
import PhotoInstantSheet from './PhotoInstantSheet';
import { useTheme } from '../theme/ThemeProvider';
import { radii, type Palette } from '../theme/tokens';
import {
  hapticImpactLight,
  hapticImpactMedium,
  hapticImpactSoft,
  hapticNotificationWarning,
  hapticSelection,
} from '../utils/haptics';
import {
  MAX_AUDIO_FILE_BYTES,
  MAX_DURATION_MS,
  type ClipRow,
} from '../types/models';

export interface OrbHomeProps {
  onOpenVault?: () => void;
  onOpenSettings?: () => void;
}

const ORB_HINT_MESSAGE = 'Pull up for Moment · Pull down for Kiss';
const ORB_KEEP_AWAKE_TAG = 'arsh-orb-kiss-recording';
const ORB_DEFAULT_MOOD = 'BIG_KISS' as const;

export default function OrbHome({ onOpenVault, onOpenSettings }: OrbHomeProps = {}) {
  const [snap, setSnap] = useState(() => runtime.getSnapshot());
  const [clips, setClips] = useState<ClipRow[]>([]);
  const [recording, setRecording] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [hintVisible, setHintVisible] = useState(false);
  const [toast, setToast] = useState<{
    message: string;
    clipId?: string;
    openSettings?: boolean;
  } | null>(null);
  const [shakeToast, setShakeToast] = useState<ShakeToastState | null>(null);

  const { colors, fonts } = useTheme();
  const styles = useMemo(
    () => makeStyles(colors, fonts.heading, fonts.body),
    [colors, fonts.heading, fonts.body]
  );

  const photoInstantsEnabled = BRAND.features.photoInstants && BRAND.features.mediaVault;
  const recorder = useAudioRecorder(RECORDING_OPTIONS);
  const recorderState = useAudioRecorderState(recorder, 100);

  const gestureRef = useRef(new OrbGestureController());
  const recordingRef = useRef(false);
  const recordingStartingRef = useRef(false);
  const draggingRef = useRef(false);
  const startedAtRef = useRef(0);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shakeToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clipsRef = useRef<ClipRow[]>([]);
  clipsRef.current = clips;
  const playbackRef = useRef<PlaybackController | null>(null);
  if (!playbackRef.current) playbackRef.current = new PlaybackController();

  // Animated values: drag/translate, gentle idle breathing glow, metering pulse.
  const dragY = useRef(new Animated.Value(0)).current;
  const dragScale = useRef(new Animated.Value(1)).current;
  const breath = useRef(new Animated.Value(0)).current;
  const meterLevel = useRef(new Animated.Value(0)).current;
  const unreadPulse = useRef(new Animated.Value(0)).current;

  useEffect(() => runtime.subscribe(setSnap), []);

  useEffect(() => {
    let cancelled = false;
    void runtime
      .getClips()
      .then((rows) => {
        if (!cancelled) setClips(rows);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [snap.clipsVersion]);

  useEffect(() => {
    void preferences.load().catch(() => undefined);
  }, []);

  // Idle breathing loop (opacity/scale only, native driver).
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(breath, {
          toValue: 1,
          duration: 2_200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(breath, {
          toValue: 0,
          duration: 2_200,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [breath]);

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(unreadPulse, {
          toValue: 1,
          duration: 900,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(unreadPulse, {
          toValue: 0,
          duration: 900,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [unreadPulse]);

  // Recording ring pulse is driven by the existing expo-audio meter (-60..0 dB).
  useEffect(() => {
    if (!recording) {
      meterLevel.setValue(0);
      return;
    }
    const normalized = Math.max(
      0,
      Math.min(1, ((recorderState.metering ?? -60) + 60) / 60)
    );
    Animated.spring(meterLevel, {
      toValue: normalized,
      speed: 30,
      bounciness: 4,
      useNativeDriver: true,
    }).start();
  }, [meterLevel, recorderState.metering, recording]);

  const glowScale = breath.interpolate({
    inputRange: [0, 1],
    outputRange: [1.05, 1.24],
  });
  const glowOpacity = breath.interpolate({
    inputRange: [0, 1],
    outputRange: [0.28, 0.58],
  });
  const unreadOpacity = unreadPulse.interpolate({
    inputRange: [0, 1],
    outputRange: [0.35, 1],
  });
  const pulseScale = meterLevel.interpolate({
    inputRange: [0, 1],
    outputRange: [1.0, 1.24],
  });
  const pulseOpacity = meterLevel.interpolate({
    inputRange: [0, 1],
    outputRange: [0.3, 0.85],
  });

  const springBack = useCallback(() => {
    Animated.parallel([
      Animated.spring(dragY, {
        toValue: 0,
        friction: 7,
        tension: 90,
        useNativeDriver: true,
      }),
      Animated.spring(dragScale, {
        toValue: 1,
        friction: 7,
        tension: 90,
        useNativeDriver: true,
      }),
    ]).start();
  }, [dragScale, dragY]);

  const bounceOrb = useCallback(() => {
    dragY.stopAnimation();
    Animated.sequence([
      Animated.timing(dragY, {
        toValue: -14,
        duration: 110,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
      Animated.spring(dragY, {
        toValue: 0,
        friction: 5,
        tension: 90,
        useNativeDriver: true,
      }),
    ]).start();
  }, [dragY]);

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  const showNotice = useCallback(
    (message: string, durationMs = 2_500) => {
      clearToastTimer();
      setToast({ message });
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = null;
        setToast(null);
      }, durationMs);
    },
    [clearToastTimer]
  );

  const showKissSent = useCallback(
    (clipId: string) => {
      clearToastTimer();
      setToast({ message: STRINGS.kissSent, clipId });
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = null;
        setToast(null);
      }, ORB_UNDO_MS);
    },
    [clearToastTimer]
  );

  const showHint = useCallback(() => {
    setHintVisible(true);
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => {
      hintTimerRef.current = null;
      setHintVisible(false);
    }, ORB_HINT_MS);
  }, []);

  const showShakeToast = useCallback((next: ShakeToastState) => {
    setShakeToast(next);
    if (shakeToastTimerRef.current) clearTimeout(shakeToastTimerRef.current);
    shakeToastTimerRef.current = setTimeout(() => {
      shakeToastTimerRef.current = null;
      setShakeToast(null);
    }, SHAKE_TOAST_MS);
  }, []);

  const clearRecordingTimers = useCallback(() => {
    if (tickRef.current) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
  }, []);

  const deleteTempRecording = useCallback(async (uri: string | null | undefined) => {
    if (!uri) return;
    try {
      const file = new File(uri);
      if (file.exists) file.delete();
    } catch {
      // Cache cleanup is best-effort.
    }
  }, []);

  const finishKissRecording = useCallback(
    async (cancelled: boolean, opts?: { silent?: boolean }) => {
      if (!recordingRef.current) return;
      const durationMs = Date.now() - startedAtRef.current;
      recordingRef.current = false;
      clearRecordingTimers();
      try {
        await recorder.stop();
      } catch {
        // Recorder may already be stopped.
      }
      try {
        await deactivateKeepAwake(ORB_KEEP_AWAKE_TAG);
      } catch {
        // ignore
      }
      try {
        await setAudioModeAsync({ allowsRecording: false });
      } catch {
        // ignore
      }
      const uri = recorder.uri;
      draggingRef.current = false;
      setRecording(false);
      setCancelling(false);
      setElapsedMs(0);
      springBack();

      const outcome = resolveOrbKissOutcome(durationMs, cancelled);
      if (outcome === 'cancelled') {
        await deleteTempRecording(uri);
        if (!opts?.silent) {
          hapticNotificationWarning();
          showNotice('Recording cancelled');
        }
        return;
      }
      if (outcome === 'discard-short') {
        // Under 0.5 s: discard silently, never save or send.
        await deleteTempRecording(uri);
        return;
      }
      if (durationMs > MAX_DURATION_MS) {
        await deleteTempRecording(uri);
        if (!opts?.silent) showNotice('Recording exceeded 8.5 seconds and was discarded.');
        return;
      }
      if (!uri) {
        if (!opts?.silent) showNotice('Recording file was not created.');
        return;
      }

      try {
        const file = new File(uri);
        const bytes = await file.bytes();
        if (bytes.byteLength < 1 || bytes.byteLength > MAX_AUDIO_FILE_BYTES) {
          await deleteTempRecording(uri);
          if (!opts?.silent) showNotice('Recording exceeded the 256 KB limit and was discarded.');
          return;
        }
        const row = await runtime.recordClip(
          bytes,
          durationMs,
          null,
          ORB_DEFAULT_MOOD
        );
        await deleteTempRecording(uri);
        if (!row) return;
        hapticImpactSoft();
        showKissSent(row.id);
      } catch (err) {
        if (!opts?.silent) {
          showNotice(err instanceof Error ? err.message : 'Could not save recording.');
        }
      }
    },
    [
      clearRecordingTimers,
      deleteTempRecording,
      recorder,
      showKissSent,
      showNotice,
      springBack,
    ]
  );

  const beginKissRecording = useCallback(async () => {
    if (recordingRef.current || recordingStartingRef.current) return;
    recordingStartingRef.current = true;
    setCancelling(false);
    clearToastTimer();
    setToast(null);
    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        if (gestureRef.current.snapshot.isRecordingPhase) gestureRef.current.reset();
        draggingRef.current = false;
        springBack();
        if (perm.canAskAgain === false) {
          clearToastTimer();
          setToast({
            message: 'Microphone access is turned off in Settings.',
            openSettings: true,
          });
          toastTimerRef.current = setTimeout(() => {
            setToast(null);
            toastTimerRef.current = null;
          }, 5000);
        } else {
          showNotice('Microphone permission is required to record a Kiss.');
        }
        return;
      }
      const afterPermission = gestureRef.current.snapshot;
      if (afterPermission.phase !== 'recording' || afterPermission.cancelRequested) {
        draggingRef.current = false;
        springBack();
        return;
      }

      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync(RECORDING_OPTIONS);
      const ready = gestureRef.current.snapshot;
      if (ready.phase !== 'recording' || ready.cancelRequested) {
        try {
          await setAudioModeAsync({ allowsRecording: false });
        } catch {
          // ignore
        }
        draggingRef.current = false;
        return;
      }

      recorder.record();
      if (!recorder.isRecording) throw new Error('Microphone recording did not start.');
      recordingRef.current = true;
      draggingRef.current = true;
      startedAtRef.current = Date.now();
      setRecording(true);
      setElapsedMs(0);
      dragScale.setValue(1.03);

      try {
        await activateKeepAwakeAsync(ORB_KEEP_AWAKE_TAG);
      } catch {
        // Wake lock is best-effort.
      }

      tickRef.current = setInterval(() => {
        if (!recordingRef.current) return;
        const ms = Date.now() - startedAtRef.current;
        setElapsedMs(ms);
        if (ms >= UI_MAX_RECORD_MS) {
          gestureRef.current.reset();
          void finishKissRecording(false);
        }
      }, 50);
    } catch (err) {
      recordingRef.current = false;
      gestureRef.current.reset();
      draggingRef.current = false;
      setRecording(false);
      setCancelling(false);
      springBack();
      try {
        await setAudioModeAsync({ allowsRecording: false });
      } catch {
        // ignore
      }
      showNotice(err instanceof Error ? err.message : 'Could not start recording.');
    } finally {
      recordingStartingRef.current = false;
    }
  }, [
    clearToastTimer,
    dragScale,
    finishKissRecording,
    recorder,
    showNotice,
    springBack,
  ]);

  const handleReleaseTransition = useCallback(
    (transition: OrbTransition) => {
      if (transition.type === 'releaseKiss') {
        draggingRef.current = false;
        setCancelling(false);
        if (recordingRef.current) {
          void finishKissRecording(transition.cancelled);
        } else {
          gestureRef.current.reset();
          springBack();
        }
        return;
      }
      if (transition.type === 'tap') {
        draggingRef.current = false;
        bounceOrb();
        showHint();
        return;
      }
      if (transition.type === 'springBack') {
        draggingRef.current = false;
        setCancelling(false);
        springBack();
      }
    },
    [bounceOrb, finishKissRecording, showHint, springBack]
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: () => {
          if (recordingRef.current) return;
          gestureRef.current.onGrant(Date.now());
          draggingRef.current = true;
          dragY.stopAnimation();
          dragScale.stopAnimation();
        },
        onPanResponderMove: (_evt, gesture) => {
          const transition = gestureRef.current.onMove(gesture.dx, gesture.dy);
          const clampedY = Math.max(-150, Math.min(150, gesture.dy));
          dragY.setValue(clampedY);
          if (transition.type === 'startKiss') {
            hapticImpactLight();
            Animated.spring(dragScale, {
              toValue: 1.03,
              useNativeDriver: true,
              tension: 260,
              friction: 18,
            }).start();
            void beginKissRecording();
            return;
          }
          if (transition.type === 'openMoment') {
            draggingRef.current = false;
            springBack();
            if (!photoInstantsEnabled) {
              showHint();
              return;
            }
            hapticImpactLight();
            setCameraOpen(true);
            return;
          }
          if (transition.type === 'cancelKiss') {
            hapticImpactMedium();
            setCancelling(true);
            Animated.spring(dragScale, {
              toValue: 0.94,
              useNativeDriver: true,
              tension: 260,
              friction: 18,
            }).start();
            return;
          }
          if (!recordingRef.current) {
            dragScale.setValue(1 - Math.min(0.08, Math.abs(clampedY) / 900));
          }
        },
        onPanResponderRelease: () => {
          const transition = gestureRef.current.onRelease(Date.now());
          handleReleaseTransition(transition);
        },
        onPanResponderTerminate: () => {
          const transition = gestureRef.current.onTerminate();
          handleReleaseTransition(transition);
        },
      }),
    [
      beginKissRecording,
      dragScale,
      dragY,
      handleReleaseTransition,
      photoInstantsEnabled,
      showHint,
      springBack,
    ]
  );

  // Backgrounding during a pull-down recording stops and discards cleanly,
  // resets the orb to idle, and prevents a pending permission prompt from
  // starting a recording later.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') return;
      const isRecording =
        recordingRef.current || gestureRef.current.snapshot.isRecordingPhase;
      abortOrbOnBackground({
        isRecording,
        resetGesture: () => {
          gestureRef.current.reset();
          draggingRef.current = false;
          clearRecordingTimers();
          setCancelling(false);
          setRecording(false);
          setElapsedMs(0);
          springBack();
        },
        stopAndDiscard: () => finishKissRecording(true, { silent: true }),
      });
    });
    return () => sub.remove();
  }, [clearRecordingTimers, finishKissRecording, springBack]);

  // Foreground-only Shake-to-Play, disabled while dragging/recording the Orb.
  useEffect(() => {
    if (!BRAND.features.keepsakeV11) return;
    let cancelled = false;
    let appState = AppState.currentState;
    let subscription: { remove: () => void } | null = null;
    const gate = createShakeToPlayGate();
    const appSub = AppState.addEventListener('change', (next) => {
      appState = next;
      if (next !== 'active') gate.reset();
    });

    const start = async () => {
      try {
        if (!(await Accelerometer.isAvailableAsync()) || cancelled) return;
        Accelerometer.setUpdateInterval(120);
        subscription = Accelerometer.addListener(({ x, y, z }) => {
          const current = preferences.get();
          const profile = runtime.getSnapshot();
          const pick = triggerShakeToPlay({
            gate,
            clips: clipsRef.current,
            x: x * GRAVITY_EARTH,
            y: y * GRAVITY_EARTH,
            z: z * GRAVITY_EARTH,
            context: {
              enabled: current.shakeToPlayEnabled,
              isForeground: appState === 'active',
              isAppLocked: current.appLocked,
              isCameraOpen: cameraOpen || isCameraSheetOpen(),
              isOrbBusy: draggingRef.current || recordingRef.current,
            },
            labelFor: (clip) =>
              `${clip.direction === 'received' ? profile.partnerName : profile.myName} · ${
                clip.time_of_day_tag || clip.context_tag || 'Kiss'
              }`,
            onToast: showShakeToast,
          });
          if (!pick) return;
          const playback = playbackRef.current;
          if (!playback) return;
          void (async () => {
            await playback.stop();
            await playback.playSingle(toPlayable(pick));
          })();
        });
      } catch {
        // Sensor unavailable (simulator/web) — Shake-to-Play stays off.
      }
    };
    void start();
    return () => {
      cancelled = true;
      subscription?.remove();
      appSub.remove();
    };
  }, [cameraOpen, showShakeToast]);

  // Unmount cleanup: timers, active recorder, wake lock, audio mode, playback.
  useEffect(() => {
    return () => {
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (shakeToastTimerRef.current) clearTimeout(shakeToastTimerRef.current);
      if (tickRef.current) {
        clearInterval(tickRef.current);
        tickRef.current = null;
      }
      if (recordingRef.current) {
        recordingRef.current = false;
        const uri = recorder.uri;
        void Promise.resolve(recorder.stop())
          .catch(() => undefined)
          .then(() => deleteTempRecording(uri))
          .catch(() => undefined);
        void deactivateKeepAwake(ORB_KEEP_AWAKE_TAG).catch(() => undefined);
        void setAudioModeAsync({ allowsRecording: false }).catch(() => undefined);
      }
      void playbackRef.current?.stop().catch(() => undefined);
    };
  }, [deleteTempRecording, recorder]);

  const onUndoKiss = useCallback(async () => {
    const clipId = toast?.clipId;
    if (!clipId) return;
    clearToastTimer();
    setToast(null);
    try {
      await runtime.deleteClip(clipId);
      hapticSelection();
    } catch {
      showNotice('Could not undo that Kiss.');
    }
  }, [clearToastTimer, showNotice, toast]);

  const hasUnread = snap.unseenKissesCount > 0 || snap.unseenMediaCount > 0;
  const seconds = Math.min(UI_MAX_RECORD_MS, elapsedMs) / 1000;

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <View style={styles.namesRow}>
          <Text style={styles.names}>{snap.myName}</Text>
          <HeartIcon size={14} color={colors.accent} filled />
          <Text style={styles.names}>{snap.partnerName}</Text>
          {hasUnread ? (
            <Animated.View
              style={[styles.unreadDot, { opacity: unreadOpacity }]}
              accessibilityLabel="New keepsakes waiting"
            />
          ) : null}
        </View>
      </View>

      <View style={styles.stage}>
        {photoInstantsEnabled ? (
          <View style={styles.cueTop} pointerEvents="none">
            <ChevronUpIcon size={20} color={colors.textSecondary} />
            <Text style={styles.cueLabel}>Moment</Text>
          </View>
        ) : (
          <View style={styles.cueTop} pointerEvents="none">
            <Text style={styles.cueLabel}>Voice Jar</Text>
          </View>
        )}

        <View style={styles.orbWrap}>
          <Animated.View
            pointerEvents="none"
            style={[
              styles.orbGlow,
              {
                opacity: glowOpacity,
                transform: [{ scale: glowScale }],
              },
              recording && styles.orbGlowRecording,
            ]}
          />
          <Animated.View
            {...panResponder.panHandlers}
            accessible
            accessibilityRole="button"
            accessibilityLabel="Orb. Pull down to record a Kiss, pull up for a Moment."
            style={[
              styles.orb,
              recording && styles.orbRecording,
              cancelling && styles.orbCancelling,
              {
                transform: [{ translateY: dragY }, { scale: dragScale }],
              },
            ]}
          >
            {recording ? (
              <>
                <Animated.View
                  pointerEvents="none"
                  style={[
                    styles.recordingRing,
                    {
                      opacity: pulseOpacity,
                      transform: [{ scale: pulseScale }],
                    },
                  ]}
                />
                <Text style={styles.recordingTime}>{seconds.toFixed(1)}</Text>
                <Text style={styles.recordingHint}>
                  {cancelling
                    ? 'Release to cancel'
                    : elapsedMs >= 700 &&
                        recorderState.metering != null &&
                        recorderState.metering < -55
                      ? 'Mic level is very low'
                      : 'Release to send'}
                </Text>
              </>
            ) : (
              <View style={styles.orbCore}>
                <ArshMark size={54} primaryColor={colors.accent} secondaryColor="#F2B880" />
              </View>
            )}
          </Animated.View>
        </View>

        <View style={styles.cueBottom} pointerEvents="none">
          <Text style={styles.cueLabel}>Kiss</Text>
          <ChevronDownIcon size={20} color={colors.textSecondary} />
        </View>
      </View>

      <View style={styles.feedbackLayer} pointerEvents="box-none">
        {toast ? (
          <View style={styles.toastPill} accessibilityLiveRegion="polite">
            <Text style={styles.toastText}>{toast.message}</Text>
            {toast.clipId ? (
              <Pressable
                onPress={() => void onUndoKiss()}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Undo kiss"
              >
                <Text style={styles.undoText}>{STRINGS.undo}</Text>
              </Pressable>
            ) : toast.openSettings ? (
              <Pressable
                onPress={() => {
                  clearToastTimer();
                  setToast(null);
                  void Linking.openSettings();
                }}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Open Settings"
              >
                <Text style={styles.undoText}>Open Settings</Text>
              </Pressable>
            ) : null}
          </View>
        ) : hintVisible ? (
          <View style={styles.hintPill} pointerEvents="none" accessibilityLiveRegion="polite">
            <Text style={styles.hintText}>
              {photoInstantsEnabled ? ORB_HINT_MESSAGE : 'Pull down to record a Kiss'}
            </Text>
          </View>
        ) : shakeToast ? (
          <View style={styles.shakePill} pointerEvents="none" accessibilityLiveRegion="polite">
            <Text style={styles.shakePillTitle}>{shakeToast.message}</Text>
            {shakeToast.label ? (
              <Text style={styles.shakePillLabel}>{shakeToast.label}</Text>
            ) : null}
          </View>
        ) : null}
      </View>

      <View style={styles.bottomNav}>
        <Pressable
          style={styles.navButton}
          onPress={onOpenVault}
          accessibilityRole="button"
          accessibilityLabel="Vault"
        >
          <VaultIcon size={20} color={colors.textSecondary} />
          <Text style={styles.navLabel}>Vault</Text>
        </Pressable>
        <Pressable
          style={styles.navButton}
          onPress={onOpenSettings}
          accessibilityRole="button"
          accessibilityLabel="Settings"
        >
          <SettingsIcon size={20} color={colors.textSecondary} />
          <Text style={styles.navLabel}>Settings</Text>
        </Pressable>
      </View>

      {photoInstantsEnabled && (
        <PhotoInstantSheet
          visible={cameraOpen}
          onClose={() => setCameraOpen(false)}
          onDone={(message) => showNotice(message)}
        />
      )}
    </View>
  );
}

const makeStyles = (colors: Palette, headingFont?: string, bodyFont?: string) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.bg },
    header: {
      paddingTop: 18,
      paddingHorizontal: 24,
      alignItems: 'center',
    },
    namesRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    names: {
      color: colors.textSecondary,
      fontSize: 13,
      letterSpacing: 0.3,
      opacity: 0.72,
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    unreadDot: {
      width: 7,
      height: 7,
      borderRadius: 4,
      backgroundColor: colors.accent,
    },
    stage: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 24,
      gap: 28,
    },
    cueTop: { alignItems: 'center', gap: 2, opacity: 0.55 },
    cueBottom: { alignItems: 'center', gap: 2, opacity: 0.55 },
    cueLabel: {
      color: colors.textSecondary,
      fontSize: 12,
      letterSpacing: 1.2,
      textTransform: 'uppercase',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    orbWrap: {
      width: 280,
      height: 280,
      alignItems: 'center',
      justifyContent: 'center',
    },
    orbGlow: {
      position: 'absolute',
      width: 220,
      height: 220,
      borderRadius: 110,
      backgroundColor: colors.accent,
    },
    orbGlowRecording: { backgroundColor: colors.accent },
    orb: {
      width: 208,
      height: 208,
      borderRadius: 104,
      backgroundColor: colors.surface,
      borderWidth: 1.5,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
      shadowColor: colors.accent,
      shadowOpacity: 0.18,
      shadowRadius: 26,
      shadowOffset: { width: 0, height: 8 },
      elevation: 6,
    },
    orbRecording: {
      backgroundColor: colors.surfaceRaised,
      borderColor: colors.accent,
    },
    orbCancelling: {
      backgroundColor: colors.surfaceRaised,
      borderColor: colors.danger,
    },
    orbCore: {
      width: 96,
      height: 96,
      borderRadius: 48,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    recordingRing: {
      position: 'absolute',
      width: 168,
      height: 168,
      borderRadius: 84,
      borderWidth: 2,
      borderColor: colors.accent,
      backgroundColor: colors.accentSoft,
    },
    recordingTime: {
      color: colors.textPrimary,
      fontSize: 42,
      fontWeight: '500',
      letterSpacing: -1,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    recordingHint: {
      color: colors.textSecondary,
      fontSize: 13,
      marginTop: 6,
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    feedbackLayer: {
      position: 'absolute',
      left: 20,
      right: 20,
      bottom: 78,
      alignItems: 'center',
    },
    toastPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
      borderRadius: radii.pill,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 18,
      paddingVertical: 11,
      shadowColor: colors.accent,
      shadowOpacity: 0.12,
      shadowRadius: 18,
      shadowOffset: { width: 0, height: 6 },
      elevation: 4,
    },
    toastText: {
      color: colors.textPrimary,
      fontSize: 14,
      fontWeight: '600',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    undoText: {
      color: colors.accent,
      fontSize: 14,
      fontWeight: '700',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    hintPill: {
      borderRadius: radii.pill,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 18,
      paddingVertical: 11,
    },
    hintText: {
      color: colors.textSecondary,
      fontSize: 13,
      fontWeight: '600',
      textAlign: 'center',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    shakePill: {
      borderRadius: radii.pill,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 18,
      paddingVertical: 11,
      alignItems: 'center',
      gap: 2,
    },
    shakePillTitle: {
      color: colors.textPrimary,
      fontSize: 14,
      fontWeight: '700',
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    shakePillLabel: {
      color: colors.textSecondary,
      fontSize: 12,
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    bottomNav: {
      flexDirection: 'row',
      justifyContent: 'center',
      gap: 40,
      paddingBottom: 18,
      paddingTop: 8,
      opacity: 0.55,
    },
    navButton: { alignItems: 'center', gap: 2, paddingHorizontal: 14, paddingVertical: 6 },
    navLabel: {
      color: colors.textSecondary,
      fontSize: 11,
      letterSpacing: 0.4,
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
  });
