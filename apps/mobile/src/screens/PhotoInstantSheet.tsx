// Phase 3.1 "Moments" unified camera sheet.
// One shutter: tap = photo Moment, hold = short video Moment (muted/unmuted),
// both sent directly to the partner through the existing queued P2P transfer
// with a 3-second Undo grace window. No review screen or save-to-vault choice.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Linking,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  CameraView,
  useCameraPermissions,
  useMicrophonePermissions,
  type CameraType,
  type FlashMode,
} from 'expo-camera';
import {
  hapticImpactLight,
  hapticImpactSoft,
  hapticSelection,
} from '../utils/haptics';
import Svg, { Circle } from 'react-native-svg';
import {
  buildPhotoInstantFromCapture,
  cleanupPreview,
} from '../services/photoCapture';
import {
  buildVideoInstantFromRecording,
  VIDEO_INSTANT_RECORD_OPTIONS,
} from '../services/videoCapture';
import {
  pauseActivePlaybackForRecording,
} from '../services/audio';
import { setCameraSheetOpen } from '../services/cameraSession';
import { preferences } from '../services/preferences';
import {
  resolveMomentPermissions,
} from '../services/momentPermissions';
import { BRAND } from '../branding/brand.config';
import { runtime } from '../services/runtime';
import {
  VIDEO_INSTANT_MAX_DURATION_SEC,
  VIDEO_INSTANT_MAX_MS,
  type MoodTag,
} from '../types/models';
import { autoTimeOfDayTag } from '../utils/keepsakeMeta';
import { useTheme } from '../theme/ThemeProvider';
import type { Palette } from '../theme/tokens';
import { MOMENT_UNDO_WINDOW_MS } from '../services/momentSendQueue';
import { STRINGS } from '../i18n/en';

const FLASH_CYCLE: FlashMode[] = ['off', 'on', 'auto'];
const FLASH_LABEL: Record<FlashMode, string> = {
  off: 'Flash off',
  on: 'Flash on',
  auto: 'Flash auto',
  screen: 'Screen flash',
};
const DEFAULT_MOMENT_MOOD: MoodTag = 'BIG_KISS';
const RING_RADIUS = 41;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function describeCaptureError(err: unknown): string {
  const message = err instanceof Error ? err.message : '';
  switch (message) {
    case 'PHOTO_INSTANT_TOO_LARGE':
      return 'That photo is too large to send as a Moment. Try again.';
    case 'VIDEO_INSTANT_TOO_LARGE':
      return 'That video is larger than the 50 MB Moment limit and was discarded.';
    case 'VIDEO_INSTANT_TOO_LONG':
      return 'Videos are limited to 30 seconds. Try a shorter Moment.';
    case 'VIDEO_INSTANT_TOO_SHORT':
      return 'That video was too short.';
    case 'VIDEO_INSTANT_MUST_BE_MP4':
    case 'UNSUPPORTED_MEDIA_FORMAT':
    case 'PHOTO_INSTANT_MUST_BE_JPEG':
    case 'MEDIA_TYPE_MISMATCH':
      return 'The camera returned an unsupported media format.';
    case 'EMPTY_MEDIA_FILE':
      return 'The camera returned an empty Moment. Try again.';
    case 'VIDEO_RECORDING_MISSING':
      return 'The recording was not saved. Try again.';
    default:
      return message || 'Moment capture failed. Please try again.';
  }
}

export default function PhotoInstantSheet({
  visible,
  onClose,
  onDone,
}: {
  visible: boolean;
  onClose: () => void;
  onDone?: (message: string) => void;
}) {
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [micPermission, requestMicPermission] = useMicrophonePermissions();
  const [facing, setFacing] = useState<CameraType>('back');
  const [flash, setFlash] = useState<FlashMode>('off');
  const [cameraReady, setCameraReady] = useState(false);
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(() => preferences.get().cameraMuted);
  const [cameraMode, setCameraMode] = useState<'picture' | 'video'>('picture');
  const [recording, setRecording] = useState(false);
  const [recordingElapsedMs, setRecordingElapsedMs] = useState(0);
  const [flashOverlay, setFlashOverlay] = useState(false);
  const [toast, setToast] = useState<{ rowId: string } | null>(null);

  const cameraRef = useRef<CameraView | null>(null);
  const recordingRef = useRef(false);
  const heldRef = useRef(false);
  const longPressHandledRef = useRef(false);
  const suppressPressRef = useRef(false);
  const recordingStartedAtRef = useRef(0);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const micRequestedRef = useRef(false);
  const { colors, fonts } = useTheme();
  const styles = useMemo(() => makeStyles(colors, fonts.heading), [colors, fonts.heading]);

  const permissionState = useMemo(
    () => resolveMomentPermissions(cameraPermission, micPermission),
    [cameraPermission, micPermission]
  );
  const effectiveMuted = permissionState.forceMutedVideo || muted;

  const clearRecordingTimer = useCallback(() => {
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
  }, []);

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  const showSentToast = useCallback(
    (rowId: string) => {
      clearToastTimer();
      setToast({ rowId });
      onDone?.(STRINGS.momentSent);
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = null;
        setToast(null);
      }, MOMENT_UNDO_WINDOW_MS);
    },
    [clearToastTimer, onDone]
  );

  useEffect(() => {
    if (visible) {
      setCameraMode('picture');
      setBusy(false);
      setError(null);
      setCameraReady(false);
      setRecording(false);
      recordingRef.current = false;
      heldRef.current = false;
      longPressHandledRef.current = false;
      suppressPressRef.current = false;
      setRecordingElapsedMs(0);
      setToast(null);
      micRequestedRef.current = false;
      setMuted(preferences.get().cameraMuted);
      void preferences.load().then((p) => setMuted(p.cameraMuted));
      setCameraSheetOpen(true);
    } else {
      heldRef.current = false;
      longPressHandledRef.current = false;
      suppressPressRef.current = false;
      setCameraSheetOpen(false);
      clearToastTimer();
      setToast(null);
    }
    return () => {
      setCameraSheetOpen(false);
    };
  }, [visible, clearToastTimer]);

  useEffect(() => {
    if (!visible) return;
    setAppActive(AppState.currentState === 'active');
    const sub = AppState.addEventListener('change', (next) => {
      setAppActive(next === 'active');
      if (next !== 'active') {
        heldRef.current = false;
        setCameraReady(false);
        // Stop native recording BEFORE <CameraView> unmounts on background.
        if (recordingRef.current) {
          void Promise.resolve(cameraRef.current?.stopRecording()).catch(() => undefined);
        }
      }
    });
    return () => sub.remove();
  }, [visible]);

  // Ask for mic once when camera is already granted and mic is undetermined.
  useEffect(() => {
    if (!visible) return;
    if (!permissionState.canUseCamera) return;
    if (permissionState.microphoneStatus !== 'undetermined') return;
    if (micRequestedRef.current) return;
    micRequestedRef.current = true;
    void Promise.resolve(requestMicPermission()).catch(() => undefined);
  }, [visible, permissionState.canUseCamera, permissionState.microphoneStatus, requestMicPermission]);

  useEffect(() => {
    return () => {
      setCameraSheetOpen(false);
      clearRecordingTimer();
      clearToastTimer();
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      if (recordingRef.current) {
        void Promise.resolve(cameraRef.current?.stopRecording()).catch(() => undefined);
      }
    };
  }, [clearRecordingTimer, clearToastTimer]);

  const handleClose = useCallback(() => {
    heldRef.current = false;
    if (recordingRef.current) {
      void Promise.resolve(cameraRef.current?.stopRecording()).catch(() => undefined);
    }
    clearToastTimer();
    setToast(null);
    setError(null);
    setCameraMode('picture');
    onClose();
  }, [clearToastTimer, onClose]);

  const onUndo = useCallback(async () => {
    if (!toast) return;
    clearToastTimer();
    const rowId = toast.rowId;
    setToast(null);
    const undone = await runtime.undoSendMoment(rowId);
    if (undone) {
      hapticSelection();
    } else {
      setError('That Moment was already sent.');
    }
  }, [clearToastTimer, toast]);

  const takePhoto = useCallback(async () => {
    if (!cameraRef.current || !cameraReady || busy || recordingRef.current || !permissionState.canUseCamera) {
      return;
    }
    // A release after a long-press recording also emits onPress; never also
    // capture a photo in that case.
    if (suppressPressRef.current || longPressHandledRef.current) {
      suppressPressRef.current = false;
      longPressHandledRef.current = false;
      return;
    }
    setBusy(true);
    setError(null);
    let previewUri: string | null = null;
    try {
      if (facing === 'front' && flash !== 'off') {
        // Soft white screen flash for front-facing captures.
        setFlashOverlay(true);
        if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
        flashTimerRef.current = setTimeout(() => {
          flashTimerRef.current = null;
          setFlashOverlay(false);
        }, 180);
      }
      const picture = await cameraRef.current.takePictureAsync({
        quality: 0.85,
        exif: false,
        skipProcessing: false,
      });
      if (!picture?.uri) throw new Error('The camera did not return a photo.');
      const prepared = await buildPhotoInstantFromCapture(
        picture.uri,
        picture.width,
        picture.height
      );
      previewUri = prepared.previewUri;
      const row = await runtime.sendMoment(prepared.bytes, {
        mediaType: 'photo',
        moodTag: DEFAULT_MOMENT_MOOD,
        timeOfDayTag: autoTimeOfDayTag(),
      });
      await cleanupPreview(previewUri);
      previewUri = null;
      hapticImpactSoft();
      showSentToast(row.id);
    } catch (err) {
      setError(describeCaptureError(err));
    } finally {
      if (previewUri) await cleanupPreview(previewUri).catch(() => undefined);
      setBusy(false);
    }
  }, [
    busy,
    cameraReady,
    facing,
    flash,
    permissionState.canUseCamera,
    showSentToast,
  ]);

  const startRecording = useCallback(async () => {
    if (
      !cameraRef.current ||
      !cameraReady ||
      busy ||
      recordingRef.current ||
      !permissionState.canRecordVideo
    ) {
      return;
    }
    longPressHandledRef.current = true;
    suppressPressRef.current = true;
    heldRef.current = true;
    setError(null);
    setBusy(true);
    setCameraMode('video');
    // Let <CameraView mode="video"> apply before starting native capture.
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    if (!heldRef.current || !cameraRef.current) {
      setBusy(false);
      setCameraMode('picture');
      longPressHandledRef.current = false;
      suppressPressRef.current = false;
      return;
    }
    try {
      await pauseActivePlaybackForRecording();
      if (!heldRef.current || !cameraRef.current) {
        setBusy(false);
        setCameraMode('picture');
        longPressHandledRef.current = false;
        suppressPressRef.current = false;
        return;
      }
      const mutedNow = permissionState.forceMutedVideo || mutedRef.current;
      recordingRef.current = true;
      recordingStartedAtRef.current = Date.now();
      setRecording(true);
      setRecordingElapsedMs(0);
      clearRecordingTimer();
      recordingTimerRef.current = setInterval(() => {
        if (!recordingRef.current) return;
        setRecordingElapsedMs(Date.now() - recordingStartedAtRef.current);
      }, 50);
      hapticImpactLight();

      const result = await cameraRef.current.recordAsync({
        ...VIDEO_INSTANT_RECORD_OPTIONS,
      });
      const durationMs = Date.now() - recordingStartedAtRef.current;
      recordingRef.current = false;
      clearRecordingTimer();
      setRecording(false);
      setRecordingElapsedMs(0);
      setCameraMode('picture');

      const prepared = await buildVideoInstantFromRecording(result?.uri, durationMs, {
        isMuted: mutedNow,
      });
      if (!prepared) {
        // Video shorter than 1.0 s is discarded silently.
        return;
      }
      const row = await runtime.sendMoment(prepared.bytes, {
        mediaType: 'video',
        durationMs: prepared.durationMs,
        isMuted: prepared.isMuted,
        moodTag: DEFAULT_MOMENT_MOOD,
        timeOfDayTag: autoTimeOfDayTag(),
      });
      hapticImpactSoft();
      showSentToast(row.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (message !== 'VIDEO_INSTANT_TOO_SHORT') {
        // Recording interruption/cancellation is silent; real failures show copy.
        if (message && !/cancel|abort|stopped/i.test(message)) {
          setError(describeCaptureError(err));
        }
      }
    } finally {
      recordingRef.current = false;
      clearRecordingTimer();
      setRecording(false);
      setRecordingElapsedMs(0);
      setCameraMode('picture');
      setBusy(false);
      longPressHandledRef.current = false;
      heldRef.current = false;
    }
  }, [
    busy,
    cameraReady,
    clearRecordingTimer,
    permissionState.canRecordVideo,
    permissionState.forceMutedVideo,
    showSentToast,
  ]);

  const stopRecording = useCallback(() => {
    heldRef.current = false;
    if (recordingRef.current) {
      void Promise.resolve(cameraRef.current?.stopRecording()).catch(() => undefined);
    }
  }, []);

  const onShutterPressOut = useCallback(() => {
    const wasHolding = heldRef.current;
    heldRef.current = false;
    if (wasHolding || recordingRef.current) {
      stopRecording();
    }
  }, [stopRecording]);

  const onToggleMute = useCallback(async () => {
    if (recordingRef.current) return;
    if (!permissionState.canRecordUnmutedVideo) {
      if (permissionState.microphoneAction === 'request') {
        try {
          const next = await requestMicPermission();
          if (next.granted) {
            setMuted(false);
            await preferences.update({ cameraMuted: false });
          }
        } catch {
          // Fall back to muted video.
        }
      } else if (permissionState.microphoneAction === 'openSettings') {
        void Linking.openSettings();
      }
      return;
    }
    const nextMuted = !effectiveMuted;
    setMuted(nextMuted);
    await preferences.update({ cameraMuted: nextMuted });
  }, [
    effectiveMuted,
    permissionState.canRecordUnmutedVideo,
    permissionState.microphoneAction,
    requestMicPermission,
  ]);

  const onPermissionAction = useCallback(() => {
    if (permissionState.cameraAction === 'request') {
      void requestCameraPermission();
    } else {
      void Linking.openSettings();
    }
  }, [permissionState.cameraAction, requestCameraPermission]);

  const canShutter =
    permissionState.canUseCamera && cameraReady && appActive && !busy && !recording;
  const progress = Math.min(1, recordingElapsedMs / VIDEO_INSTANT_MAX_MS);
  const dashOffset = RING_CIRCUMFERENCE * (1 - progress);
  const secondsLabel = (Math.min(VIDEO_INSTANT_MAX_MS, recordingElapsedMs) / 1000).toFixed(1);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      statusBarTranslucent
      onRequestClose={handleClose}
    >
      <View style={styles.root}>
        {visible && permissionState.canUseCamera && appActive ? (
          <CameraView
            ref={cameraRef}
            style={styles.cameraFill}
            facing={facing}
            flash={facing === 'front' ? 'off' : flash}
            mode={cameraMode}
            videoQuality="720p"
            mute={effectiveMuted}
            onCameraReady={() => setCameraReady(true)}
            onRecordingProgress={(event) => {
              if (recordingRef.current) {
                const duration = Number(event?.duration ?? 0);
                if (Number.isFinite(duration) && duration > 0) {
                  // Native progress is authoritative when available.
                  setRecordingElapsedMs((prev) =>
                    Math.max(prev, Math.round(duration * 1000))
                  );
                }
              }
            }}
          />
        ) : (
          <View style={styles.cameraBlack} />
        )}

        {flashOverlay ? <View style={styles.flashOverlay} pointerEvents="none" /> : null}

        <View style={styles.topBar}>
          <Pressable style={styles.topButton} onPress={handleClose} accessibilityLabel="Close camera">
            <Text style={styles.topButtonText}>Close</Text>
          </Pressable>
          {permissionState.canUseCamera ? (
            <View style={styles.topActions}>
              <Pressable
                style={styles.topButton}
                onPress={() => setFlash((f) => FLASH_CYCLE[(FLASH_CYCLE.indexOf(f) + 1) % FLASH_CYCLE.length])}
                disabled={recording}
                accessibilityLabel="Toggle flash"
              >
                <Text style={styles.topButtonText}>{FLASH_LABEL[flash]}</Text>
              </Pressable>
              <Pressable
                style={styles.topButton}
                onPress={() => {
                  setCameraReady(false);
                  setFacing((f) => (f === 'back' ? 'front' : 'back'));
                }}
                disabled={recording || busy}
                accessibilityLabel="Flip camera"
              >
                <Text style={styles.topButtonText}>Flip</Text>
              </Pressable>
              <Pressable
                style={[styles.topButton, effectiveMuted && styles.topButtonMuted]}
                onPress={() => void onToggleMute()}
                disabled={recording}
                accessibilityLabel={effectiveMuted ? 'Microphone muted' : 'Microphone on'}
              >
                <Text style={styles.topButtonText}>
                  {effectiveMuted ? 'Mic off' : 'Mic on'}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        {permissionState.cameraStatus === 'loading' ? (
          <View style={styles.permissionBox}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : !permissionState.canUseCamera ? (
          <View style={styles.permissionBox}>
            <Text style={styles.permissionTitle}>Camera access needed</Text>
            <Text style={styles.permissionBody}>
              {BRAND.displayName} uses the camera and microphone to capture and send private photos and
              videos to your partner.
            </Text>
            <Text style={styles.permissionBody}>
              {permissionState.cameraAction === 'request'
                ? 'Allow camera access to capture Moments for your partner.'
                : 'Camera access is turned off. Enable it in Android Settings to capture Moments.'}
            </Text>
            <Pressable
              style={[styles.primaryButton, styles.permissionButton]}
              onPress={onPermissionAction}
            >
              <Text style={styles.primaryButtonText}>
                {permissionState.cameraAction === 'request' ? 'Allow camera' : 'Open Settings'}
              </Text>
            </Pressable>
          </View>
        ) : !appActive ? (
          <View style={styles.permissionBox}>
            <Text style={styles.permissionTitle}>Camera paused</Text>
            <Text style={styles.permissionBody}>
              Come back to {BRAND.displayName} to keep capturing Moments.
            </Text>
          </View>
        ) : null}

        {permissionState.canUseCamera && (
          <View style={styles.captureBar}>
            <Text style={styles.captureHint}>
              {recording
                ? `Recording ${secondsLabel}s · release to send`
                : busy
                  ? 'Preparing your Moment…'
                  : 'Tap for photo · Hold for video'}
            </Text>
            {permissionState.showMicDeniedHint && !recording ? (
              <Text style={styles.micHint}>
                Microphone is off — photos and muted videos still work.
              </Text>
            ) : null}
            {error ? <Text style={styles.cameraError}>{error}</Text> : null}

            <View style={styles.shutterWrap}>
              {recording ? (
                <Svg width={94} height={94} style={styles.ring}>
                  <Circle
                    cx={47}
                    cy={47}
                    r={RING_RADIUS}
                    stroke="rgba(255,255,255,0.28)"
                    strokeWidth={4}
                    fill="none"
                  />
                  <Circle
                    cx={47}
                    cy={47}
                    r={RING_RADIUS}
                    stroke={colors.accent}
                    strokeWidth={4}
                    fill="none"
                    strokeDasharray={`${RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`}
                    strokeDashoffset={dashOffset}
                    strokeLinecap="round"
                    transform="rotate(-90 47 47)"
                  />
                </Svg>
              ) : null}
              <Pressable
                style={[
                  styles.shutter,
                  recording && styles.shutterRecording,
                  !canShutter && !recording && styles.disabled,
                ]}
                onPress={() => void takePhoto()}
                onLongPress={() => void startRecording()}
                onPressOut={onShutterPressOut}
                delayLongPress={250}
                disabled={!permissionState.canUseCamera || !appActive}
                accessibilityRole="button"
                accessibilityLabel="Capture photo or hold to record video"
              >
                <View style={[styles.shutterInner, recording && styles.shutterInnerRecording]} />
              </Pressable>
              {busy && !recording ? (
                <ActivityIndicator color={colors.accent} style={styles.shutterSpinner} />
              ) : null}
            </View>
            <Text style={styles.captureSubHint}>
              Videos up to {VIDEO_INSTANT_MAX_DURATION_SEC}s · {effectiveMuted ? 'muted' : 'with sound'}
            </Text>
          </View>
        )}

        {toast ? (
          <View style={styles.toast} accessibilityLiveRegion="polite">
            <Text style={styles.toastText}>{STRINGS.momentSent}</Text>
            <Pressable style={styles.undoButton} onPress={() => void onUndo()} hitSlop={8}>
              <Text style={styles.undoText}>{STRINGS.undo}</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette, headingFont?: string) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: '#000' },
    cameraFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
    cameraBlack: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: '#000',
    },
    flashOverlay: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: 'rgba(255,255,255,0.82)',
    },
    topBar: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      paddingTop: 42,
      paddingHorizontal: 16,
      paddingBottom: 12,
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      backgroundColor: 'rgba(0,0,0,0.45)',
      gap: 8,
    },
    topActions: { flexDirection: 'row', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' },
    topButton: {
      backgroundColor: 'rgba(0,0,0,0.5)',
      borderRadius: 999,
      paddingVertical: 8,
      paddingHorizontal: 12,
    },
    topButtonMuted: { backgroundColor: 'rgba(180,40,40,0.65)' },
    topButtonText: { color: '#fff', fontSize: 12, fontWeight: '700' },
    permissionBox: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 32,
      gap: 12,
      backgroundColor: colors.bg,
    },
    permissionTitle: {
      color: colors.textPrimary,
      fontSize: 20,
      fontWeight: '700',
      textAlign: 'center',
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    permissionBody: {
      color: colors.textSecondary,
      fontSize: 14,
      lineHeight: 20,
      textAlign: 'center',
    },
    permissionButton: { marginTop: 8, minWidth: 190 },
    captureBar: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      paddingTop: 14,
      paddingBottom: 34,
      paddingHorizontal: 20,
      alignItems: 'center',
      backgroundColor: 'rgba(0,0,0,0.55)',
      gap: 6,
    },
    captureHint: { color: '#fff', fontSize: 12, textAlign: 'center', fontWeight: '600' },
    micHint: { color: '#ffd38a', fontSize: 11, textAlign: 'center' },
    captureSubHint: { color: 'rgba(255,255,255,0.7)', fontSize: 10, textAlign: 'center' },
    cameraError: { color: '#ff8a8a', fontSize: 12, textAlign: 'center' },
    shutterWrap: {
      width: 94,
      height: 94,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 2,
    },
    ring: { position: 'absolute', top: 0, left: 0 },
    shutter: {
      width: 78,
      height: 78,
      borderRadius: 39,
      borderWidth: 4,
      borderColor: '#fff',
      alignItems: 'center',
      justifyContent: 'center',
    },
    shutterRecording: { borderColor: 'rgba(255,255,255,0.65)' },
    shutterInner: {
      width: 58,
      height: 58,
      borderRadius: 29,
      backgroundColor: '#fff',
    },
    shutterInnerRecording: {
      width: 34,
      height: 34,
      borderRadius: 8,
      backgroundColor: colors.accent,
    },
    shutterSpinner: { position: 'absolute', bottom: -2 },
    toast: {
      position: 'absolute',
      left: 24,
      right: 24,
      bottom: 178,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      backgroundColor: 'rgba(18,18,20,0.92)',
      borderRadius: 14,
      borderWidth: 1,
      borderColor: 'rgba(255,255,255,0.14)',
      paddingVertical: 11,
      paddingHorizontal: 16,
    },
    toastText: { color: '#fff', fontSize: 13, fontWeight: '700' },
    undoButton: {
      borderRadius: 999,
      paddingVertical: 6,
      paddingHorizontal: 12,
      backgroundColor: colors.accent,
    },
    undoText: { color: colors.onAccent, fontSize: 12, fontWeight: '800' },
    primaryButton: {
      backgroundColor: colors.accent,
      borderRadius: 12,
      paddingVertical: 14,
      alignItems: 'center',
      marginTop: 4,
      paddingHorizontal: 24,
    },
    primaryButtonText: { color: colors.onAccent, fontSize: 15, fontWeight: '700' },
    disabled: { opacity: 0.4 },
  });
