// Screen 2: Home — the warm greeting card (both names, Kisses/Moments counters,
// Play All, arrival banner), Press-and-Hold orb for new Kisses, optional note
// and mood tag, plus the Moments camera entry.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  Linking,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { File } from 'expo-file-system';
import {
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorderState,
  useAudioRecorder,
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
import { runtime } from '../services/runtime';
import { preferences } from '../services/preferences';
import { ArshMark, CameraIcon, HeartIcon, MicIcon } from '../components/Icons';
import { PillButton } from '../components/PillButton';
import { SurfaceCard } from '../components/SurfaceCard';
import PhotoInstantSheet from './PhotoInstantSheet';
import OrbHome from './OrbHome';
import { useTheme } from '../theme/ThemeProvider';
import { radii, type Palette } from '../theme/tokens';
import { MOOD_TAG_META } from '../utils/keepsakeMeta';
import { favoritesFirstShuffle } from '../utils/smartShuffle';
import {
  createShakeToPlayGate,
  GRAVITY_EARTH,
  SHAKE_TOAST_MS,
  triggerShakeToPlay,
  type ShakeToastState,
} from '../services/shakeToPlay';
import {
  hapticImpactLight,
  hapticImpactMedium,
  hapticImpactSoft,
  hapticNotificationWarning,
} from '../utils/haptics';
import {
  MAX_AUDIO_FILE_BYTES,
  MAX_DURATION_MS,
  MAX_MEMORY_NOTE_CHARS,
  MIN_DURATION_MS,
  MOOD_TAGS,
  type ClipRow,
  type MoodTag,
} from '../types/models';

const CANCEL_SLIDE_PX = 80;
const KEEP_AWAKE_TAG = 'arsh-recording';

export default function HomeScreen({
  onNavigate,
}: {
  onNavigate?: (tab: 'vault' | 'settings') => void;
} = {}) {
  const [snap, setSnap] = useState(() => runtime.getSnapshot());
  const [note, setNote] = useState('');
  const [moodTag, setMoodTag] = useState<MoodTag>('BIG_KISS');
  const [shakeEnabled, setShakeEnabled] = useState(() => preferences.get().shakeToPlayEnabled);
  const [homeStyle, setHomeStyle] = useState(() => preferences.get().homeStyle);
  const [recording, setRecording] = useState(false);
  const { colors, fonts, paletteName } = useTheme();
  const styles = useMemo(
    () => makeStyles(colors, fonts.heading, fonts.body),
    [colors, fonts.heading, fonts.body]
  );
  const captionColor = colors.textMuted;
  const [cancelling, setCancelling] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [openSettingsNeeded, setOpenSettingsNeeded] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [nudgeBusy, setNudgeBusy] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [clips, setClips] = useState<ClipRow[]>([]);
  const [momentCount, setMomentCount] = useState(0);
  const [playAllActive, setPlayAllActive] = useState(false);
  const [shakeToast, setShakeToast] = useState<ShakeToastState | null>(null);
  const photoInstantsEnabled = BRAND.features.photoInstants && BRAND.features.mediaVault;

  const recorder = useAudioRecorder(RECORDING_OPTIONS);
  const recorderState = useAudioRecorderState(recorder, 120);

  const recordingRef = useRef(false);
  const gestureActiveRef = useRef(false);
  const cancelRequestedRef = useRef(false);
  const startedAtRef = useRef(0);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shakeToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noteRef = useRef(note);
  noteRef.current = note;
  const clipsRef = useRef<ClipRow[]>([]);
  clipsRef.current = clips;
  const playbackRef = useRef<PlaybackController | null>(null);
  if (!playbackRef.current) playbackRef.current = new PlaybackController();

  useEffect(() => runtime.subscribe(setSnap), []);

  useEffect(() => {
    const unsub = preferences.subscribe((p) => {
      setShakeEnabled(p.shakeToPlayEnabled);
      setHomeStyle(p.homeStyle);
    });
    void preferences.load().then((p) => {
      setShakeEnabled(p.shakeToPlayEnabled);
      setHomeStyle(p.homeStyle);
    });
    return unsub;
  }, []);

  useEffect(() => {
    return () => {
      if (tickRef.current) clearInterval(tickRef.current);
      if (heartbeatRef.current) clearInterval(heartbeatRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (shakeToastTimerRef.current) clearTimeout(shakeToastTimerRef.current);
      void playbackRef.current?.stop().catch(() => undefined);
    };
  }, []);

  const reloadDashboard = useCallback(async () => {
    const [rows, media] = await Promise.all([runtime.getClips(), runtime.getMediaItems()]);
    setClips(rows);
    setMomentCount(media.length);
  }, []);

  useEffect(() => {
    void reloadDashboard();
  }, [reloadDashboard, snap.clipsVersion, snap.mediaVersion]);

  // Play All excludes locked kisses; Sleep Queue keeps its own separate queue.
  const playableClips = useMemo(
    () => clips.filter((clip) => isPlayable(clip) && clip.is_clip_locked !== 1),
    [clips]
  );

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 2600);
  }, []);

  const showShakeToast = useCallback((next: ShakeToastState) => {
    setShakeToast(next);
    if (shakeToastTimerRef.current) clearTimeout(shakeToastTimerRef.current);
    shakeToastTimerRef.current = setTimeout(() => {
      shakeToastTimerRef.current = null;
      setShakeToast(null);
    }, SHAKE_TOAST_MS);
  }, []);

  const onPlayAll = useCallback(async () => {
    const playback = playbackRef.current;
    if (!playback) return;
    if (playAllActive) {
      await playback.stop();
      setPlayAllActive(false);
      return;
    }
    if (playableClips.length === 0) return;
    const playable = playableClips.map(toPlayable);
    const ordered = BRAND.features.keepsakeV11
      ? favoritesFirstShuffle(playable)
      : playable.filter((clip) => clip.is_clip_locked !== 1);
    setPlayAllActive(true);
    await playback.playAll(ordered, {
      onFinishAll: () => setPlayAllActive(false),
      onTrackChange: (id) => {
        if (!id) setPlayAllActive(false);
      },
    });
  }, [playAllActive, playableClips]);

  // Foreground-only Shake-to-Play on Home, sharing the same warm pill/toast
  // feedback and haptic as Vault.
  useEffect(() => {
    if (!BRAND.features.keepsakeV11 || homeStyle === 'orb') return;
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
              isCameraOpen: cameraOpen,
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
            setPlayAllActive(false);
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
  }, [cameraOpen, homeStyle, showShakeToast]);

  const clearRecordingTimers = useCallback(() => {
    if (tickRef.current) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
    if (heartbeatRef.current) {
      clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
    }
  }, []);

  const resetRecordingState = useCallback(() => {
    recordingRef.current = false;
    gestureActiveRef.current = false;
    cancelRequestedRef.current = false;
    setRecording(false);
    setCancelling(false);
    setElapsedMs(0);
    clearRecordingTimers();
  }, [clearRecordingTimers]);

  const deleteTempRecording = useCallback(async (uri: string | null | undefined) => {
    if (!uri) return;
    try {
      const file = new File(uri);
      if (file.exists) file.delete();
    } catch {
      // Cache cleanup is best-effort.
    }
  }, []);

  const finishRecording = useCallback(
    async (cancelled: boolean) => {
      if (!recordingRef.current) return;
      const durationMs = Date.now() - startedAtRef.current;
      recordingRef.current = false;
      clearRecordingTimers();
      try {
        await recorder.stop();
      } catch {
        // Recorder may have already stopped.
      }
      try {
        await deactivateKeepAwake(KEEP_AWAKE_TAG);
      } catch {
        // ignore
      }
      try {
        await setAudioModeAsync({ allowsRecording: false });
      } catch {
        // ignore
      }
      const uri = recorder.uri;
      resetRecordingState();

      if (cancelled) {
        await deleteTempRecording(uri);
        hapticNotificationWarning();
        showToast('Recording cancelled');
        return;
      }

      if (durationMs < MIN_DURATION_MS) {
        await deleteTempRecording(uri);
        showToast('Hold a little longer to record (at least 0.5 s)');
        return;
      }
      if (durationMs > MAX_DURATION_MS) {
        await deleteTempRecording(uri);
        setError('Recording exceeded 8.5 seconds and was discarded.');
        return;
      }
      if (!uri) {
        setError('Recording file was not created.');
        return;
      }

      try {
        const file = new File(uri);
        const bytes = await file.bytes();
        if (bytes.byteLength < 1 || bytes.byteLength > MAX_AUDIO_FILE_BYTES) {
          await deleteTempRecording(uri);
          setError('Recording exceeded the 256 KB limit and was discarded.');
          return;
        }
        const row = await runtime.recordClip(bytes, durationMs, noteRef.current, moodTag);
        await deleteTempRecording(uri);
        if (!row) {
          setError('Recording was outside the accepted 0.5–8.5 second range.');
          return;
        }
        setNote('');
        setError(null);
        hapticImpactSoft();
        showToast(STRINGS.kissSent);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not save recording.');
      }
    },
    [clearRecordingTimers, deleteTempRecording, moodTag, recorder, resetRecordingState, showToast]
  );

  const beginRecording = useCallback(async () => {
    if (recordingRef.current) return;
    gestureActiveRef.current = true;
    cancelRequestedRef.current = false;
    setError(null);
    setOpenSettingsNeeded(false);
    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        gestureActiveRef.current = false;
        setOpenSettingsNeeded(perm.canAskAgain === false);
        setError(
          perm.canAskAgain === false
            ? 'Microphone access is turned off in Settings.'
            : 'Microphone permission is required to record a clip.'
        );
        return;
      }
      if (!gestureActiveRef.current) return; // released while permission dialog was up

      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync(RECORDING_OPTIONS);
      if (!gestureActiveRef.current) return;
      if (cancelRequestedRef.current) {
        gestureActiveRef.current = false;
        return;
      }

      recorder.record();
      if (!recorder.isRecording) throw new Error('Microphone recording did not start.');
      recordingRef.current = true;
      startedAtRef.current = Date.now();
      setRecording(true);
      setCancelling(false);
      setElapsedMs(0);

      try {
        await activateKeepAwakeAsync(KEEP_AWAKE_TAG);
      } catch {
        // Wake lock is best-effort.
      }

      tickRef.current = setInterval(() => {
        if (!recordingRef.current) return;
        const ms = Date.now() - startedAtRef.current;
        setElapsedMs(ms);
        if (ms >= UI_MAX_RECORD_MS) {
          void finishRecording(cancelRequestedRef.current);
        }
      }, 50);

      heartbeatRef.current = setInterval(() => {
        if (!recordingRef.current) return;
        hapticImpactLight();
      }, 600);
    } catch (err) {
      gestureActiveRef.current = false;
      recordingRef.current = false;
      setError(err instanceof Error ? err.message : 'Could not start recording.');
    }
  }, [finishRecording, recorder]);

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        void beginRecording();
      },
      onPanResponderMove: (_evt, gesture) => {
        if (!gestureActiveRef.current) return;
        const shouldCancel = gesture.dx < -CANCEL_SLIDE_PX;
        if (shouldCancel !== cancelRequestedRef.current) {
          cancelRequestedRef.current = shouldCancel;
          setCancelling(shouldCancel);
          if (shouldCancel && recordingRef.current) {
            hapticImpactMedium();
          }
        }
      },
      onPanResponderRelease: () => {
        const cancelled = cancelRequestedRef.current;
        gestureActiveRef.current = false;
        if (recordingRef.current) {
          void finishRecording(cancelled);
        } else if (cancelled) {
          cancelRequestedRef.current = false;
          setCancelling(false);
        }
      },
      onPanResponderTerminate: () => {
        gestureActiveRef.current = false;
        cancelRequestedRef.current = false;
        if (recordingRef.current) void finishRecording(true);
      },
    })
  ).current;

  // Cancel any in-flight recording when leaving the foreground.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active' && recordingRef.current) {
        gestureActiveRef.current = false;
        void finishRecording(true);
      }
    });
    return () => sub.remove();
  }, [finishRecording]);

  const onImHere = useCallback(async () => {
    if (nudgeBusy) return;
    setNudgeBusy(true);
    try {
      const ok = await runtime.sendImHere();
      showToast(ok ? "Sent 'I'm here' nudge" : 'Nudge needs a connected pairing');
    } finally {
      setNudgeBusy(false);
    }
  }, [nudgeBusy, showToast]);

  const online = snap.channelState === 'open';
  const presenceLabel = snap.demoMode
    ? 'Solo Demo'
    : online && snap.partnerOnline
      ? `${snap.partnerName} is here`
      : online
        ? 'Connected'
        : `Waiting for ${snap.partnerName}`;

  if (homeStyle === 'orb') {
    return (
      <OrbHome
        onOpenVault={() => onNavigate?.('vault')}
        onOpenSettings={() => onNavigate?.('settings')}
      />
    );
  }

  const seconds = Math.min(UI_MAX_RECORD_MS, elapsedMs) / 1000;
  const hasNewArrivals = snap.unseenKissesCount > 0 || snap.unseenMediaCount > 0;
  const arrivalParts = [
    snap.unseenKissesCount > 0
      ? `${snap.unseenKissesCount} kiss${snap.unseenKissesCount === 1 ? '' : 'es'}`
      : null,
    snap.unseenMediaCount > 0
      ? `${snap.unseenMediaCount} moment${snap.unseenMediaCount === 1 ? '' : 's'}`
      : null,
  ].filter(Boolean);

  return (
    <View style={styles.screen}>
      <ScrollView
        style={styles.root}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <SurfaceCard style={styles.headerCard}>
          <View style={styles.headerTop}>
            <View style={styles.headerNames}>
              <View style={styles.brandRow}>
                <ArshMark size={18} primaryColor={colors.accent} secondaryColor="#F2B880" />
                <Text style={styles.brand}>{BRAND.displayName}</Text>
              </View>
              <View style={styles.greetingRow}>
                <Text style={styles.greeting}>{snap.myName}</Text>
                <HeartIcon size={18} color={colors.accent} filled />
                <Text style={styles.greeting}>{snap.partnerName}</Text>
              </View>
            </View>
            <View style={[styles.presencePill, online && styles.presencePillOnline]}>
              <View style={[styles.dot, online && styles.dotOnline]} />
              <Text style={styles.presenceText}>{presenceLabel}</Text>
            </View>
          </View>

          <View style={styles.dashboardRow}>
            <View style={styles.counterPill}>
              <Text style={styles.counterValue}>{clips.length}</Text>
              <Text style={styles.counterLabel}>Kisses</Text>
            </View>
            <View style={styles.counterPill}>
              <Text style={styles.counterValue}>{momentCount}</Text>
              <Text style={styles.counterLabel}>Moments</Text>
            </View>
            <PillButton
              label={playAllActive ? STRINGS.stop : STRINGS.playAll}
              variant="primary"
              style={styles.playAllButton}
              onPress={() => void onPlayAll()}
              disabled={!playAllActive && playableClips.length === 0}
              accessibilityLabel="Play all kisses"
            />
          </View>

          {hasNewArrivals ? (
            <View style={styles.arrivalBanner} accessibilityLiveRegion="polite">
              <View style={styles.arrivalDot} />
              <Text style={styles.arrivalText}>
                New from {snap.partnerName} · {arrivalParts.join(' · ')} waiting
              </Text>
            </View>
          ) : null}
        </SurfaceCard>

        {snap.storageAlert && (
          <View style={styles.alertBanner}>
            <Text style={styles.alertText}>
              Phone storage is low — free space or reclaim old clips in Settings.
            </Text>
            <Pressable onPress={() => runtime.dismissStorageAlert()}>
              <Text style={styles.alertDismiss}>Dismiss</Text>
            </Pressable>
          </View>
        )}

        <View style={styles.orbArea}>
          <View style={styles.orbRow}>
            <View style={styles.orbHaloOuter}>
              <View style={[styles.orbHaloInner, recording && styles.orbHaloInnerRecording]}>
                <View
                  {...panResponder.panHandlers}
                  style={[
                    styles.orb,
                    recording && styles.orbRecording,
                    cancelling && styles.orbCancelling,
                  ]}
                >
                  {recording ? (
                    <Text style={styles.orbTime}>{seconds.toFixed(1)}</Text>
                  ) : (
                    <MicIcon size={34} color={colors.onAccent} strokeWidth={2} />
                  )}
                  <Text style={[styles.orbSub, recording && styles.orbSubRecording]}>
                    {cancelling
                      ? 'Release to cancel'
                      : recording
                        ? 'Release to send'
                        : 'Hold to record'}
                  </Text>
                </View>
              </View>
            </View>
            {photoInstantsEnabled && (
              <Pressable
                style={[styles.cameraButton, recording && styles.disabled]}
                onPress={() => setCameraOpen(true)}
                disabled={recording}
                accessibilityRole="button"
                accessibilityLabel="Open Moments camera"
              >
                <CameraIcon size={22} color={colors.textPrimary} />
                <Text style={styles.cameraLabel}>Moments</Text>
              </Pressable>
            )}
          </View>
          <Text style={styles.hint}>
            {cancelling
              ? 'Slide back right to keep recording'
              : 'Slide left while holding to cancel · 0.5–8.0 s'}
          </Text>
          {recording && (
            <View style={styles.meterWrap}>
              <View style={styles.meterTrack}>
                <View
                  style={[
                    styles.meterFill,
                    {
                      width: `${Math.round(
                        Math.max(0, Math.min(1, ((recorderState.metering ?? -60) + 60) / 60)) * 100
                      )}%`,
                    },
                  ]}
                />
              </View>
              <Text style={styles.maxHint}>
                {(recorderState.metering ?? -160) < -55
                  ? 'Mic level is very low — check microphone access'
                  : 'Speak or make a sound to check the mic · auto-stops at 8.0 s'}
              </Text>
            </View>
          )}
        </View>

        {BRAND.features.keepsakeV11 && (
          <View style={styles.moodRow}>
            {MOOD_TAGS.map((m) => {
              const active = moodTag === m;
              return (
                <Pressable
                  key={m}
                  style={[styles.moodChip, active && styles.moodChipActive]}
                  onPress={() => setMoodTag(m)}
                  disabled={recording}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={`Mood ${MOOD_TAG_META[m].label}`}
                >
                  <Text style={[styles.moodText, active && styles.moodTextActive]}>
                    {MOOD_TAG_META[m].emoji} {MOOD_TAG_META[m].label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}

        <View style={styles.noteBox}>
          <Text style={styles.noteLabel}>One-line note (optional)</Text>
          <TextInput
            style={styles.noteInput}
            value={note}
            onChangeText={setNote}
            editable={!recording}
            maxLength={MAX_MEMORY_NOTE_CHARS}
            placeholder="A small thought for this moment…"
            placeholderTextColor={captionColor}
            returnKeyType="done"
          />
          <Text style={styles.noteCount}>
            {note.length}/{MAX_MEMORY_NOTE_CHARS}
          </Text>
        </View>

        {error ? (
          <View style={styles.errorRow}>
            <Text style={styles.error}>{error}</Text>
            {openSettingsNeeded && (
              <Pressable onPress={() => void Linking.openSettings()} hitSlop={6}>
                <Text style={styles.openSettingsLink}>Open Settings</Text>
              </Pressable>
            )}
          </View>
        ) : null}
        {toast ? <Text style={styles.toast}>{toast}</Text> : null}
        {BRAND.features.keepsakeV11 && !snap.demoMode && (
          <Text style={styles.hintSmall}>
            {shakeEnabled
              ? 'Shake-to-Play is on: shake while in the app to play an unlocked favorite.'
              : 'Shake-to-Play is off (Settings → Keepsake playback).'}
            {paletteName === 'sunlitRoseCream' ? ' · Sunlit Rose Cream' : ''}
          </Text>
        )}

        <PillButton
          label={nudgeBusy ? 'Sending…' : STRINGS.imHere}
          variant="secondary"
          style={[styles.imHere, snap.demoMode && styles.disabled]}
          onPress={onImHere}
          disabled={snap.demoMode || nudgeBusy}
          accessibilityLabel="Send an I’m here nudge"
        />
      </ScrollView>

      {shakeToast ? (
        <View style={styles.shakePill} pointerEvents="none" accessibilityLiveRegion="polite">
          <Text style={styles.shakePillTitle}>{shakeToast.message}</Text>
          {shakeToast.label ? (
            <Text style={styles.shakePillLabel}>{shakeToast.label}</Text>
          ) : null}
        </View>
      ) : null}

      {photoInstantsEnabled && (
        <PhotoInstantSheet
          visible={cameraOpen}
          onClose={() => setCameraOpen(false)}
          onDone={(message) => showToast(message)}
        />
      )}
    </View>
  );
}

const makeStyles = (colors: Palette, headingFont?: string, bodyFont?: string) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.bg },
    root: { flex: 1, backgroundColor: colors.bg },
    scrollContent: { paddingHorizontal: 20, paddingTop: 26, paddingBottom: 28, flexGrow: 1 },
    headerCard: { marginBottom: 18, gap: 14, borderRadius: radii.card },
    headerTop: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'flex-start',
      gap: 12,
    },
    headerNames: { flex: 1 },
    brandRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    brand: {
      color: colors.accent,
      fontSize: 12,
      letterSpacing: 2,
      textTransform: 'uppercase',
      ...(headingFont ? { fontFamily: headingFont } : {}),
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    greetingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 7,
      marginTop: 6,
    },
    greeting: {
      color: colors.textPrimary,
      fontSize: 25,
      fontWeight: '600',
      lineHeight: 30,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    presencePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      backgroundColor: colors.surfaceRaised,
      borderRadius: 999,
      paddingHorizontal: 10,
      paddingVertical: 6,
      maxWidth: 160,
    },
    presencePillOnline: { backgroundColor: colors.accentSoft },
    dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.textMuted },
    dotOnline: { backgroundColor: colors.presenceOnline },
    presenceText: {
      color: colors.textSecondary,
      fontSize: 11,
      flexShrink: 1,
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    dashboardRow: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
    counterPill: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: 5,
      backgroundColor: colors.accentSoft,
      borderRadius: radii.pill,
      paddingHorizontal: 12,
      paddingVertical: 7,
    },
    counterValue: {
      color: colors.textPrimary,
      fontSize: 15,
      fontWeight: '700',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    counterLabel: {
      color: colors.textSecondary,
      fontSize: 11,
      fontWeight: '600',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    playAllButton: {
      minHeight: 38,
      paddingHorizontal: 16,
      paddingVertical: 8,
      borderRadius: radii.pill,
      marginLeft: 'auto',
    },
    arrivalBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: colors.blushSurface ?? colors.surfaceRaised,
      borderRadius: radii.input,
      paddingHorizontal: 12,
      paddingVertical: 9,
    },
    arrivalDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: colors.accent,
    },
    arrivalText: {
      color: colors.textPrimary,
      fontSize: 12,
      fontWeight: '600',
      flex: 1,
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    alertBanner: {
      marginBottom: 14,
      backgroundColor: colors.surfaceRaised,
      borderRadius: radii.input,
      padding: 12,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    alertText: { color: colors.warning, fontSize: 13, flex: 1, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    alertDismiss: { color: colors.accent, fontWeight: '700', fontSize: 13, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    orbArea: { alignItems: 'center', marginTop: 10, marginBottom: 22 },
    orbRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 16 },
    orbHaloOuter: {
      width: 238,
      height: 238,
      borderRadius: 119,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    orbHaloInner: {
      width: 204,
      height: 204,
      borderRadius: 102,
      backgroundColor: colors.overlayTint ?? colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    orbHaloInnerRecording: {
      transform: [{ scale: 1.06 }],
    },
    cameraButton: {
      width: 68,
      height: 68,
      borderRadius: 34,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 3,
      shadowColor: colors.accent,
      shadowOpacity: 0.1,
      shadowRadius: 12,
      shadowOffset: { width: 0, height: 4 },
      elevation: 2,
    },
    cameraLabel: { color: colors.textSecondary, fontSize: 10, fontWeight: '700', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    orb: {
      width: 170,
      height: 170,
      borderRadius: 85,
      backgroundColor: colors.accent,
      borderWidth: 2,
      borderColor: 'rgba(255,255,255,0.45)',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      shadowColor: colors.accent,
      shadowOpacity: 0.34,
      shadowRadius: 22,
      shadowOffset: { width: 0, height: 10 },
      elevation: 8,
    },
    orbRecording: {
      backgroundColor: colors.accent,
      borderColor: colors.onAccent,
      transform: [{ scale: 1.05 }],
    },
    orbCancelling: {
      backgroundColor: colors.danger,
      borderColor: colors.onAccent,
      transform: [{ scale: 0.96 }],
    },
    orbTime: {
      color: colors.onAccent,
      fontSize: 40,
      fontWeight: '600',
      letterSpacing: -1,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    orbSub: {
      color: colors.onAccent,
      fontSize: 13,
      fontWeight: '600',
      opacity: 0.95,
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    orbSubRecording: {
      opacity: 0.9,
    },
    hint: { color: colors.textSecondary, fontSize: 13, marginTop: 16, textAlign: 'center', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    maxHint: { color: colors.accent, fontSize: 12, marginTop: 6, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    meterWrap: { width: '100%', alignItems: 'center', marginTop: 6 },
    meterTrack: {
      width: '56%',
      height: 5,
      borderRadius: 3,
      overflow: 'hidden',
      backgroundColor: colors.border,
    },
    meterFill: { height: '100%', backgroundColor: colors.accent },
    moodRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginBottom: 12,
    },
    moodChip: {
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      borderRadius: 999,
      paddingHorizontal: 11,
      paddingVertical: 7,
    },
    moodChipActive: { backgroundColor: colors.accent, borderColor: colors.accent },
    moodText: { color: colors.textSecondary, fontSize: 12, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    moodTextActive: { color: colors.onAccent },
    noteBox: { marginTop: 4 },
    noteLabel: { color: colors.textSecondary, fontSize: 13, marginBottom: 6, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    noteInput: {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: radii.input,
      color: colors.textPrimary,
      paddingHorizontal: 14,
      paddingVertical: 11,
      fontSize: 15,
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    noteCount: { color: colors.textMuted, fontSize: 11, alignSelf: 'flex-end', marginTop: 4, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    errorRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginTop: 12 },
    error: { color: colors.danger, fontSize: 14, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    openSettingsLink: { color: colors.accent, fontSize: 14, fontWeight: '700', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    toast: { color: colors.accent, fontSize: 14, marginTop: 12, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    hintSmall: { color: colors.textMuted, fontSize: 12, marginTop: 10, lineHeight: 17, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    imHere: {
      marginTop: 18,
      borderRadius: radii.button,
    },
    disabled: { opacity: 0.4 },
    shakePill: {
      position: 'absolute',
      left: 20,
      right: 20,
      bottom: 24,
      borderRadius: radii.pill,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 18,
      paddingVertical: 12,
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
  });
