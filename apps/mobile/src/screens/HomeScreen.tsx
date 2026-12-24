// Screen 2: Home — Press-and-Hold Orb, presence pill, optional 1-line note
// and Phase 2 mood tag selector.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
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
import * as Haptics from 'expo-haptics';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { BRAND } from '../branding/brand.config';
import { STRINGS } from '../i18n/en';
import {
  RECORDING_OPTIONS,
  UI_MAX_RECORD_MS,
} from '../services/audio';
import { runtime } from '../services/runtime';
import { preferences } from '../services/preferences';
import { PillButton } from '../components/PillButton';
import { useTheme } from '../theme/ThemeProvider';
import type { Palette } from '../theme/tokens';
import { MOOD_TAG_META } from '../utils/keepsakeMeta';
import {
  MAX_AUDIO_FILE_BYTES,
  MAX_DURATION_MS,
  MAX_MEMORY_NOTE_CHARS,
  MIN_DURATION_MS,
  MOOD_TAGS,
  type MoodTag,
} from '../types/models';

const CANCEL_SLIDE_PX = 80;
const KEEP_AWAKE_TAG = 'arsh-recording';

export default function HomeScreen() {
  const [snap, setSnap] = useState(() => runtime.getSnapshot());
  const [note, setNote] = useState('');
  const [moodTag, setMoodTag] = useState<MoodTag>('BIG_KISS');
  const [shakeEnabled, setShakeEnabled] = useState(() => preferences.get().shakeToPlayEnabled);
  const [recording, setRecording] = useState(false);
  const { colors, fonts, paletteName } = useTheme();
  const styles = useMemo(() => makeStyles(colors, fonts.heading), [colors, fonts.heading]);
  const captionColor = colors.textMuted;
  const [cancelling, setCancelling] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [nudgeBusy, setNudgeBusy] = useState(false);

  const recorder = useAudioRecorder(RECORDING_OPTIONS);
  const recorderState = useAudioRecorderState(recorder, 120);

  const recordingRef = useRef(false);
  const gestureActiveRef = useRef(false);
  const cancelRequestedRef = useRef(false);
  const startedAtRef = useRef(0);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noteRef = useRef(note);
  noteRef.current = note;

  useEffect(() => runtime.subscribe(setSnap), []);

  useEffect(() => {
    const unsub = preferences.subscribe((p) => setShakeEnabled(p.shakeToPlayEnabled));
    void preferences.load().then((p) => setShakeEnabled(p.shakeToPlayEnabled));
    return unsub;
  }, []);

  useEffect(() => {
    return () => {
      if (tickRef.current) clearInterval(tickRef.current);
      if (heartbeatRef.current) clearInterval(heartbeatRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 2600);
  }, []);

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
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
        showToast('Recording cancelled');
        return;
      }

      if (durationMs < MIN_DURATION_MS) {
        await deleteTempRecording(uri);
        showToast('Too short — hold a little longer');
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
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
          () => undefined
        );
        const demo = runtime.getSnapshot().demoMode;
        showToast(demo ? 'Saved to your Vault' : 'Saved — sending when connected');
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
    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        gestureActiveRef.current = false;
        setError('Microphone permission is required to record a clip.');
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
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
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
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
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
        : 'Offline — clips wait safely';

  const seconds = Math.min(UI_MAX_RECORD_MS, elapsedMs) / 1000;

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.header}>
        <View>
          <Text style={styles.brand}>{BRAND.displayName}</Text>
          <Text style={styles.greeting}>Hi {snap.myName}</Text>
        </View>
        <View style={[styles.presencePill, online && styles.presencePillOnline]}>
          <View style={[styles.dot, online && styles.dotOnline]} />
          <Text style={styles.presenceText}>{presenceLabel}</Text>
        </View>
      </View>

      {snap.storageAlert && (
        <View style={styles.alertBanner}>
          <Text style={styles.alertText}>
            Storage is almost full. Free space before receiving new clips.
          </Text>
          <Pressable onPress={() => runtime.dismissStorageAlert()}>
            <Text style={styles.alertDismiss}>Dismiss</Text>
          </Pressable>
        </View>
      )}

      <View style={styles.orbArea}>
        <View
          {...panResponder.panHandlers}
          style={[
            styles.orb,
            recording && styles.orbRecording,
            cancelling && styles.orbCancelling,
          ]}
        >
          <Text style={styles.orbTime}>
            {recording ? seconds.toFixed(1) : 'Hold'}
          </Text>
          <Text style={styles.orbSub}>
            {cancelling
              ? 'Release to cancel'
              : recording
                ? 'Release to send'
                : 'Press & hold'}
          </Text>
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

      {error ? <Text style={styles.error}>{error}</Text> : null}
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
  );
}

const makeStyles = (colors: Palette, headingFont?: string) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    scrollContent: { paddingHorizontal: 26, paddingTop: 34, paddingBottom: 22, flexGrow: 1 },
    header: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'flex-start',
      gap: 12,
    },
    brand: {
      color: colors.accent,
      fontSize: 13,
      letterSpacing: 2,
      textTransform: 'uppercase',
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    greeting: {
      color: colors.textPrimary,
      fontSize: 24,
      fontWeight: '600',
      marginTop: 4,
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
      maxWidth: 190,
    },
    presencePillOnline: { backgroundColor: colors.accentSoft },
    dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.textMuted },
    dotOnline: { backgroundColor: colors.presenceOnline },
    presenceText: { color: colors.textSecondary, fontSize: 12, flexShrink: 1 },
    alertBanner: {
      marginTop: 16,
      backgroundColor: colors.surfaceRaised,
      borderRadius: 12,
      padding: 12,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    alertText: { color: colors.warning, fontSize: 13, flex: 1 },
    alertDismiss: { color: colors.accent, fontWeight: '700', fontSize: 13 },
    orbArea: { alignItems: 'center', marginTop: 24, marginBottom: 18 },
    orb: {
      width: 208,
      height: 208,
      borderRadius: 104,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    orbRecording: {
      backgroundColor: colors.surfaceRaised,
      borderColor: colors.accent,
      transform: [{ scale: 1.04 }],
    },
    orbCancelling: {
      backgroundColor: colors.surfaceRaised,
      borderColor: colors.danger,
      transform: [{ scale: 0.96 }],
    },
    orbTime: {
      color: colors.textPrimary,
      fontSize: 42,
      fontWeight: '500',
      letterSpacing: -1,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    orbSub: { color: colors.textSecondary, fontSize: 14, marginTop: 6 },
    hint: { color: colors.textSecondary, fontSize: 13, marginTop: 16, textAlign: 'center' },
    maxHint: { color: colors.accent, fontSize: 12, marginTop: 6 },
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
      paddingHorizontal: 10,
      paddingVertical: 6,
    },
    moodChipActive: { backgroundColor: colors.accent, borderColor: colors.accent },
    moodText: { color: colors.textSecondary, fontSize: 12, fontWeight: '600' },
    moodTextActive: { color: colors.onAccent },
    noteBox: { marginTop: 4 },
    noteLabel: { color: colors.textSecondary, fontSize: 13, marginBottom: 6 },
    noteInput: {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 10,
      color: colors.textPrimary,
      paddingHorizontal: 14,
      paddingVertical: 10,
      fontSize: 15,
    },
    noteCount: { color: colors.textMuted, fontSize: 11, alignSelf: 'flex-end', marginTop: 4 },
    error: { color: colors.danger, fontSize: 14, marginTop: 12 },
    toast: { color: colors.accent, fontSize: 14, marginTop: 12 },
    hintSmall: { color: colors.textMuted, fontSize: 12, marginTop: 10, lineHeight: 17 },
    imHere: {
      marginTop: 18,
      backgroundColor: colors.surfaceRaised,
      borderRadius: 12,
      paddingVertical: 14,
      alignItems: 'center',
    },
    disabled: { opacity: 0.4 },
    imHereText: { color: colors.textPrimary, fontWeight: '600', fontSize: 15 },
  });
