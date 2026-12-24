// Screen 3: Vault — Received / Sent / Favorites tabs, smart-shuffle Play All,
// per-clip favorite/lock/mood/time editing, Sleep Audio Queue with pause gap,
// timer, 30s fade-out + Bedside Dim, and foreground-only Shake-to-Play.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { File } from 'expo-file-system';
import { Accelerometer } from 'expo-sensors';
import { BRAND } from '../branding/brand.config';
import { STRINGS } from '../i18n/en';
import { PlaybackController } from '../services/audio';
import { clipFileUri, isPlayable, toPlayable } from '../utils/clips';
import { preferences, type AppPreferences } from '../services/preferences';
import { isCameraSheetOpen } from '../services/cameraSession';
import { registerPlaybackInterrupt } from '../services/audio';
import { runtime } from '../services/runtime';
import {
  createShakeToPlayGate,
  GRAVITY_EARTH,
  SHAKE_TOAST_MS,
  triggerShakeToPlay,
  type ShakeToastState,
} from '../services/shakeToPlay';
import {
  SLEEP_TIMER_OPTIONS_MIN,
  SleepQueueEngine,
} from '../services/sleepQueue';
import {
  MOOD_TAG_META,
  clampInt,
  formatFriendlyTimestamp,
} from '../utils/keepsakeMeta';
import { favoritesFirstShuffle } from '../utils/smartShuffle';
import {
  MOOD_TAGS,
  TIME_OF_DAY_TAGS,
  type ClipRow,
  type MoodTag,
  type TimeOfDayTag,
} from '../types/models';
import { ArshMark, MoonIcon, PlayIcon, ShuffleIcon, StarIcon, StopIcon } from '../components/Icons';
import { SurfaceCard } from '../components/SurfaceCard';
import { StatusBadge, type ClipStatus } from '../components/StatusBadge';
import MediaVaultPanel from './MediaVaultPanel';
import { useTheme } from '../theme/ThemeProvider';
import { radii, type Palette } from '../theme/tokens';

type Tab = 'received' | 'sent' | 'favorites';

function statusLabel(clip: ClipRow): { text: string; tone: 'ok' | 'wait' | 'warn' | 'bad' } {
  if (clip.audio_state === 'reclaimed') return { text: 'Reclaimed', tone: 'warn' };
  if (clip.audio_state === 'missing') {
    return {
      text: clip.direction === 'sent' ? 'Audio missing' : 'Missing — sync to heal',
      tone: 'warn',
    };
  }
  if (clip.direction === 'received') return { text: 'Received', tone: 'ok' };
  switch (clip.transfer_state) {
    case 'delivered':
      return { text: 'Delivered', tone: 'ok' };
    case 'sending':
      return { text: 'Sending…', tone: 'wait' };
    case 'failed':
      return { text: 'Failed', tone: 'bad' };
    default:
      return { text: 'Waiting for partner', tone: 'wait' };
  }
}

function badgeStatus(text: string): ClipStatus {
  if (text.startsWith('Delivered')) return 'Delivered';
  if (text.startsWith('Sending')) return 'Sending';
  if (text.startsWith('Failed')) return 'Failed';
  if (text.startsWith('Missing')) return 'Missing';
  if (text.startsWith('Reclaimed')) return 'Reclaimed';
  return 'Queued';
}

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

export default function VaultScreen({
  sleepActive = false,
  onSleepActiveChange,
}: {
  sleepActive?: boolean;
  onSleepActiveChange?: (active: boolean) => void;
} = {}) {
  const [snap, setSnap] = useState(() => runtime.getSnapshot());
  const [section, setSection] = useState<'audio' | 'media'>('audio');
  const [clips, setClips] = useState<ClipRow[]>([]);
  const [tab, setTab] = useState<Tab>('received');
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [playAllActive, setPlayAllActive] = useState(false);
  const [sleepQueueActive, setSleepQueueActive] = useState(false);
  const [sleepExpanded, setSleepExpanded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<AppPreferences>(() => preferences.get());
  const [shakeToast, setShakeToast] = useState<ShakeToastState | null>(null);

  const playbackRef = useRef<PlaybackController | null>(null);
  if (!playbackRef.current) playbackRef.current = new PlaybackController();
  const sleepRef = useRef<SleepQueueEngine | null>(null);
  if (!sleepRef.current) sleepRef.current = new SleepQueueEngine();
  const clipsRef = useRef<ClipRow[]>([]);
  clipsRef.current = clips;
  const shakeToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { colors, fonts } = useTheme();
  const styles = useMemo(
    () => makeStyles(colors, fonts.heading, fonts.body),
    [colors, fonts.heading, fonts.body]
  );

  useEffect(() => runtime.subscribe(setSnap), []);
  useEffect(() => {
    const unsub = preferences.subscribe(setPrefs);
    void preferences.load().then(setPrefs);
    return unsub;
  }, []);

  // Moment arrivals show a subtle badge on the Moments tab; opening/viewing
  // the section clears it. Shake-to-Play is disabled while the Moments camera
  // sheet is open as well as while this media section is selected.
  useEffect(() => {
    if (section === 'media' && snap.unseenMediaCount > 0) {
      runtime.markMediaSeen();
    }
    if (section === 'audio' && snap.unseenKissesCount > 0) {
      runtime.markKissesSeen();
    }
  }, [section, snap.unseenMediaCount, snap.unseenKissesCount, snap.clipsVersion]);

  useEffect(() => {
    const playback = playbackRef.current;
    const sleep = sleepRef.current;
    return () => {
      sleep?.stop();
      void playback?.stop();
      if (shakeToastTimerRef.current) clearTimeout(shakeToastTimerRef.current);
    };
  }, []);

  // Parent mirrors sleep state for Bedside Dim theming; if the engine stops on
  // its own (timer elapsed), sync the local flag back down.
  useEffect(() => {
    if (!sleepActive && sleepQueueActive) {
      sleepRef.current?.stop();
      setSleepQueueActive(false);
      setPlayingId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sleepActive]);

  const reload = useCallback(async () => {
    const rows = await runtime.getClips();
    setClips(rows);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, snap.clipsVersion]);

  const filtered = useMemo(() => {
    if (tab === 'received') return clips.filter((c) => c.direction === 'received');
    if (tab === 'sent') return clips.filter((c) => c.direction === 'sent');
    return clips.filter((c) => c.is_favorite === 1);
  }, [clips, tab]);

  const playableInTab = useMemo(
    () =>
      filtered
        .filter((clip) => isPlayable(clip) && clip.is_clip_locked !== 1)
        .map(toPlayable),
    [filtered]
  );

  const onTrackChange = useCallback((id: string | null) => {
    setPlayingId(id);
    if (id) {
      void runtime.markPlayed(id).catch(() => undefined);
    }
  }, []);

  const stopPlayback = useCallback(async () => {
    if (sleepRef.current?.isActive) {
      sleepRef.current.stop();
    }
    await playbackRef.current?.stop();
    setPlayingId(null);
    setPlayAllActive(false);
    setSleepQueueActive(false);
    onSleepActiveChange?.(false);
  }, [onSleepActiveChange]);

  // Pause any active voice/sleep playback before video recording starts.
  useEffect(() => {
    return registerPlaybackInterrupt(() => stopPlayback());
  }, [stopPlayback]);

  const onPlayOne = useCallback(
    async (clip: ClipRow) => {
      if (!isPlayable(clip)) return;
      const playback = playbackRef.current!;
      if (sleepQueueActive) await stopPlayback();
      if (playingId === clip.id && !playAllActive && !sleepQueueActive) {
        await stopPlayback();
        return;
      }
      setPlayAllActive(false);
      await playback.playSingle(toPlayable(clip), { onTrackChange });
    },
    [onTrackChange, playAllActive, playingId, sleepQueueActive, stopPlayback]
  );

  const onPlayAll = useCallback(async () => {
    if (sleepQueueActive) {
      await stopPlayback();
      return;
    }
    if (playAllActive) {
      await stopPlayback();
      return;
    }
    if (playableInTab.length === 0) return;
    // Unlocked favorites first, then other unlocked kisses, lightly shuffled
    // within each group without replacement.
    const ordered = BRAND.features.keepsakeV11
      ? favoritesFirstShuffle(playableInTab)
      : playableInTab;
    setPlayAllActive(true);
    await playbackRef.current!.playAll(ordered, {
      onTrackChange,
      onFinishAll: () => {
        setPlayAllActive(false);
        setPlayingId(null);
      },
    });
  }, [onTrackChange, playAllActive, playableInTab, sleepQueueActive, stopPlayback]);

  const startSleepQueue = useCallback(async () => {
    if (sleepQueueActive) {
      await stopPlayback();
      return;
    }
    const playback = playbackRef.current!;
    const engine = sleepRef.current!;
    await playback.stop();
    const queue = clipsRef.current.filter(isPlayable).map(toPlayable);
    if (queue.length === 0) return;
    const current = preferences.get();
    setPlayAllActive(false);
    const started = engine.start(
      queue,
      {
        pauseGapSec: current.sleepPauseGapSec,
        timerMinutes: current.sleepTimerMinutes,
        fadeOut: current.sleepFadeOut,
        bedsideDim: current.bedsideDim,
      },
      {
        onVolumeChange: (volume) => playback.setVolume(volume),
        onPlay: (clip) => {
          void playback.playSleepClip(clip, {
            initialVolume: engine.currentVolume,
            onTrackChange,
            onFinish: () => engine.notifyTrackFinished(clip.id),
          });
        },
        onStop: () => {
          setSleepQueueActive(false);
          onSleepActiveChange?.(false);
          setPlayingId(null);
          void playback.stop().catch(() => undefined);
        },
      }
    );
    if (started) {
      setSleepQueueActive(true);
      onSleepActiveChange?.(true);
    }
  }, [onSleepActiveChange, onTrackChange, sleepQueueActive, stopPlayback]);

  const showShakeToast = useCallback((next: ShakeToastState) => {
    setShakeToast(next);
    if (shakeToastTimerRef.current) clearTimeout(shakeToastTimerRef.current);
    shakeToastTimerRef.current = setTimeout(() => {
      shakeToastTimerRef.current = null;
      setShakeToast(null);
    }, SHAKE_TOAST_MS);
  }, []);

  // Foreground-only Shake-to-Play: plays a weighted-random unlocked favorite,
  // pulses a light haptic, and shows the warm floating-pill feedback.
  useEffect(() => {
    if (!BRAND.features.keepsakeV11 || section === 'media') return;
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
              isCameraOpen: isCameraSheetOpen(),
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
            await stopPlayback();
            await playback.playSingle(toPlayable(pick), { onTrackChange });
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
  }, [onTrackChange, section, showShakeToast, stopPlayback]);

  const onToggleFavorite = useCallback(
    async (clip: ClipRow) => {
      await runtime.toggleFavorite(clip.id, clip.is_favorite !== 1);
      await reload();
    },
    [reload]
  );

  const onToggleLock = useCallback(
    async (clip: ClipRow) => {
      await runtime.setClipLocked(clip.id, clip.is_clip_locked !== 1);
      await reload();
    },
    [reload]
  );

  const onChangeMood = useCallback(
    async (clip: ClipRow, moodTag: MoodTag) => {
      await runtime.setMoodTag(clip.id, moodTag);
      await reload();
    },
    [reload]
  );

  const onChangeTimeOfDay = useCallback(
    async (clip: ClipRow, timeOfDayTag: TimeOfDayTag) => {
      await runtime.setTimeOfDayTag(clip.id, timeOfDayTag);
      await reload();
    },
    [reload]
  );

  const updatePrefs = useCallback(async (patch: Partial<AppPreferences>) => {
    setPrefs(await preferences.update(patch));
  }, []);

  const onRetry = useCallback(
    async (clip: ClipRow) => {
      setBusyId(clip.id);
      try {
        await runtime.retryClip(clip.id);
        await reload();
      } finally {
        setBusyId(null);
      }
    },
    [reload]
  );

  const onDelete = useCallback(
    (clip: ClipRow) => {
      Alert.alert(
        STRINGS.deleteKissTitle,
        STRINGS.deleteForBothNote,
        [
          { text: STRINGS.cancel, style: 'cancel' },
          {
            text: STRINGS.delete,
            style: 'destructive',
            onPress: async () => {
              setBusyId(clip.id);
              try {
                if (playingId === clip.id) await stopPlayback();
                await runtime.deleteClip(clip.id);
                await reload();
              } finally {
                setBusyId(null);
              }
            },
          },
        ]
      );
    },
    [playingId, reload, stopPlayback]
  );

  const renderClip = ({ item }: { item: ClipRow }) => {
    const status = statusLabel(item);
    const playable = isPlayable(item);
    const isPlaying = playingId === item.id;
    const canRetry =
      item.direction === 'sent' && item.transfer_state === 'failed' && item.audio_state === 'present';
    const editing = editingId === item.id;
    return (
      <SurfaceCard style={styles.card}>
        <View style={styles.cardTop}>
          <Pressable
            style={[styles.playButton, !playable && styles.disabled]}
            onPress={() => void onPlayOne(item)}
            disabled={!playable}
          >
            {isPlaying ? (
              <StopIcon size={14} color={colors.accent} />
            ) : (
              <PlayIcon size={16} color={colors.accent} />
            )}
          </Pressable>
          <View style={styles.cardMeta}>
            <View style={styles.tagRow}>
              <Text style={styles.contextTag}>{item.time_of_day_tag || item.context_tag || 'Clip'}</Text>
              <Text style={styles.duration}>{formatDuration(item.duration_ms)}</Text>
              <Text style={styles.when}>{formatFriendlyTimestamp(item.created_at)}</Text>
            </View>
            {BRAND.features.keepsakeV11 && (
              <View style={styles.keepsakeRow}>
                <Text style={styles.moodBadge}>
                  {MOOD_TAG_META[item.mood_tag].emoji} {MOOD_TAG_META[item.mood_tag].label}
                </Text>
                {item.is_clip_locked === 1 && <Text style={styles.lockBadge}>🔒 Locked</Text>}
              </View>
            )}
            {item.memory_note ? (
              <Text style={styles.note}>{item.memory_note}</Text>
            ) : (
              <Text style={styles.noteEmpty}>No note</Text>
            )}
            {(status.tone === 'bad' || status.tone === 'warn' || item.played_count > 0) && (
              <View style={styles.statusRow}>
                {(status.tone === 'bad' || status.tone === 'warn') && (
                  <StatusBadge status={badgeStatus(status.text)} />
                )}
                {item.played_count > 0 && (
                  <Text style={styles.played}>Played {item.played_count}×</Text>
                )}
              </View>
            )}
          </View>
          <Pressable
            style={styles.star}
            onPress={() => void onToggleFavorite(item)}
            hitSlop={8}
            accessibilityLabel={item.is_favorite === 1 ? 'Remove favorite' : 'Mark favorite'}
          >
            <StarIcon
              size={20}
              color={item.is_favorite === 1 ? colors.accent : colors.textMuted}
              filled={item.is_favorite === 1}
            />
          </Pressable>
        </View>

        {BRAND.features.keepsakeV11 && (
          <View style={styles.keepsakeActions}>
            <Pressable
              style={styles.smallButton}
              onPress={() => setEditingId(editing ? null : item.id)}
            >
              <Text style={styles.smallButtonText}>{editing ? 'Done' : 'Edit mood'}</Text>
            </Pressable>
            <Pressable
              style={styles.smallButton}
              onPress={() => void onToggleLock(item)}
              accessibilityLabel={item.is_clip_locked === 1 ? 'Unlock clip' : 'Lock clip from Shake-to-Play'}
            >
              <Text style={styles.smallButtonText}>
                {item.is_clip_locked === 1 ? 'Unlock' : 'Lock from shake'}
              </Text>
            </Pressable>
          </View>
        )}

        {editing && (
          <View style={styles.editor}>
            <Text style={styles.editorLabel}>Mood</Text>
            <View style={styles.editorChips}>
              {MOOD_TAGS.map((mood) => {
                const selected = item.mood_tag === mood;
                return (
                  <Pressable
                    key={mood}
                    style={[styles.editorChip, selected && styles.editorChipActive]}
                    onPress={() => void onChangeMood(item, mood)}
                  >
                    <Text style={[styles.editorChipText, selected && styles.editorChipTextActive]}>
                      {MOOD_TAG_META[mood].emoji} {MOOD_TAG_META[mood].label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={styles.editorLabel}>Time of day</Text>
            <View style={styles.editorChips}>
              {TIME_OF_DAY_TAGS.map((tag) => {
                const selected = item.time_of_day_tag === tag;
                return (
                  <Pressable
                    key={tag}
                    style={[styles.editorChip, selected && styles.editorChipActive]}
                    onPress={() => void onChangeTimeOfDay(item, tag)}
                  >
                    <Text style={[styles.editorChipText, selected && styles.editorChipTextActive]}>
                      {tag}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        )}

        {(canRetry || item.transfer_state === 'failed') && (
          <View style={styles.actionsRow}>
            {canRetry && (
              <Pressable
                style={[styles.smallButton, busyId === item.id && styles.disabled]}
                onPress={() => void onRetry(item)}
                disabled={busyId === item.id}
              >
                <Text style={styles.smallButtonText}>{STRINGS.retry}</Text>
              </Pressable>
            )}
            <Pressable
              style={[styles.smallButton, styles.smallDanger, busyId === item.id && styles.disabled]}
              onPress={() => onDelete(item)}
              disabled={busyId === item.id}
            >
              <Text style={[styles.smallButtonText, styles.smallDangerText]}>{STRINGS.delete}</Text>
            </Pressable>
          </View>
        )}
        {!(canRetry || item.transfer_state === 'failed') && (
          <Pressable
            style={styles.deleteLink}
            onPress={() => onDelete(item)}
            disabled={busyId === item.id}
            hitSlop={6}
          >
            <Text style={styles.deleteLinkText}>{STRINGS.delete}</Text>
          </Pressable>
        )}
      </SurfaceCard>
    );
  };

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.brand}>{BRAND.displayName}</Text>
        <Text style={styles.title}>{STRINGS.navVault}</Text>
      </View>

      {BRAND.features.mediaVault && (
        <View style={styles.sectionTabs}>
          {(
            [
              [
                'audio',
                snap.unseenKissesCount > 0
                  ? `${STRINGS.vaultKisses} · ${snap.unseenKissesCount} new`
                  : STRINGS.vaultKisses,
              ],
              [
                'media',
                snap.unseenMediaCount > 0
                  ? `${STRINGS.vaultMoments} · ${snap.unseenMediaCount} new`
                  : STRINGS.vaultMoments,
              ],
            ] as Array<['audio' | 'media', string]>
          ).map(([key, label]) => (
            <Pressable
              key={key}
              style={[styles.sectionTab, section === key && styles.sectionTabActive]}
              onPress={() => setSection(key)}
              accessibilityRole="tab"
              accessibilityState={{ selected: section === key }}
            >
              <Text
                style={[
                  styles.sectionTabText,
                  section === key && styles.sectionTabTextActive,
                ]}
              >
                {label}
              </Text>
            </Pressable>
          ))}
        </View>
      )}

      {section === 'media' && BRAND.features.mediaVault ? (
        <MediaVaultPanel />
      ) : (
        <>
      <View style={styles.tabs}>
        {(
          [
            ['received', STRINGS.vaultReceived],
            ['sent', STRINGS.vaultSent],
            ['favorites', STRINGS.vaultFavorites],
          ] as Array<[Tab, string]>
        ).map(([key, label]) => (
          <Pressable
            key={key}
            style={[styles.tab, tab === key && styles.tabActive]}
            onPress={() => setTab(key)}
          >
            <Text style={[styles.tabText, tab === key && styles.tabTextActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>

      <View style={styles.actionRow}>
        <Pressable
          style={[
            styles.playAll,
            playableInTab.length === 0 && styles.disabled,
            playAllActive && styles.playAllActive,
          ]}
          onPress={() => void onPlayAll()}
          disabled={playableInTab.length === 0}
        >
          {playAllActive ? (
            <StopIcon size={13} color={colors.onAccent} />
          ) : BRAND.features.keepsakeV11 ? (
            <ShuffleIcon size={15} color={colors.onAccent} />
          ) : (
            <PlayIcon size={14} color={colors.onAccent} />
          )}
          <Text style={styles.playAllText}>
            {playAllActive
              ? STRINGS.stop
              : `${BRAND.features.keepsakeV11 ? 'Smart shuffle' : STRINGS.playAll} (${playableInTab.length})`}
          </Text>
        </Pressable>
        {BRAND.features.keepsakeV11 && (
          <Pressable
            style={[
              styles.sleepToggle,
              (sleepExpanded || sleepQueueActive) && styles.sleepToggleActive,
            ]}
            onPress={() => {
              if (!sleepQueueActive) setSleepExpanded((prev) => !prev);
            }}
            disabled={sleepQueueActive}
            accessibilityRole="button"
            accessibilityState={{
              expanded: sleepExpanded || sleepQueueActive,
              disabled: sleepQueueActive,
            }}
            accessibilityLabel="Sleep Audio Queue"
          >
            <MoonIcon
              size={15}
              color={sleepExpanded || sleepQueueActive ? colors.accent : colors.textSecondary}
            />
            <Text
              style={[
                styles.sleepToggleText,
                (sleepExpanded || sleepQueueActive) && styles.sleepToggleTextActive,
              ]}
            >
              {sleepQueueActive ? 'Sleeping' : 'Sleep'}
            </Text>
          </Pressable>
        )}
      </View>

      {BRAND.features.keepsakeV11 && (sleepExpanded || sleepQueueActive) && (
        <View style={styles.sleepPanel}>
          <View style={styles.sleepHeader}>
            <Text style={styles.sleepTitle}>
              Sleep Audio Queue{sleepQueueActive ? ' · playing' : ''}
            </Text>
            <Pressable
              style={[styles.sleepStart, sleepQueueActive && styles.sleepStartActive]}
              onPress={() => void startSleepQueue()}
              disabled={clips.filter(isPlayable).length === 0}
            >
              <Text style={styles.sleepStartText}>
                {sleepQueueActive ? 'Stop' : 'Start'}
              </Text>
            </Pressable>
          </View>
          <View style={styles.stepperRow}>
            <Text style={styles.sleepLabel}>Pause gap</Text>
            <View style={styles.stepper}>
              <Pressable
                style={styles.stepButton}
                onPress={() =>
                  void updatePrefs({
                    sleepPauseGapSec: clampInt(prefs.sleepPauseGapSec - 1, 1, 30, 2),
                  })
                }
                accessibilityLabel="Decrease pause gap"
              >
                <Text style={styles.stepButtonText}>−</Text>
              </Pressable>
              <Text style={styles.stepperValue}>{prefs.sleepPauseGapSec}s</Text>
              <Pressable
                style={styles.stepButton}
                onPress={() =>
                  void updatePrefs({
                    sleepPauseGapSec: clampInt(prefs.sleepPauseGapSec + 1, 1, 30, 2),
                  })
                }
                accessibilityLabel="Increase pause gap"
              >
                <Text style={styles.stepButtonText}>+</Text>
              </Pressable>
            </View>
          </View>
          <View style={styles.stepperRow}>
            <Text style={styles.sleepLabel}>Timer</Text>
            <View style={styles.timerChips}>
              {SLEEP_TIMER_OPTIONS_MIN.map((minutes) => {
                const selected = prefs.sleepTimerMinutes === minutes;
                return (
                  <Pressable
                    key={minutes}
                    style={[styles.editorChip, selected && styles.editorChipActive]}
                    onPress={() => void updatePrefs({ sleepTimerMinutes: minutes })}
                  >
                    <Text
                      style={[
                        styles.editorChipText,
                        selected && styles.editorChipTextActive,
                      ]}
                    >
                      {minutes === 0 ? 'Off' : `${minutes}m`}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          <View style={styles.toggleRow}>
            <Pressable
              style={[styles.editorChip, prefs.sleepFadeOut && styles.editorChipActive]}
              onPress={() => void updatePrefs({ sleepFadeOut: !prefs.sleepFadeOut })}
            >
              <Text
                style={[
                  styles.editorChipText,
                  prefs.sleepFadeOut && styles.editorChipTextActive,
                ]}
              >
                30s fade {prefs.sleepFadeOut ? 'on' : 'off'}
              </Text>
            </Pressable>
            <Pressable
              style={[styles.editorChip, prefs.bedsideDim && styles.editorChipActive]}
              onPress={() => void updatePrefs({ bedsideDim: !prefs.bedsideDim })}
            >
              <Text
                style={[
                  styles.editorChipText,
                  prefs.bedsideDim && styles.editorChipTextActive,
                ]}
              >
                Bedside Dim {prefs.bedsideDim ? 'on' : 'off'}
              </Text>
            </Pressable>
          </View>
        </View>
      )}

      <FlatList
        data={filtered}
        keyExtractor={(item) => item.id}
        renderItem={renderClip}
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          <SurfaceCard style={styles.emptyCard}>
            <View style={styles.emptyHalo}>
              <ArshMark size={40} primaryColor={colors.accent} secondaryColor="#F2B880" />
            </View>
            <Text style={styles.empty}>
              {tab === 'favorites'
                ? STRINGS.emptyFavorites
                : tab === 'sent'
                  ? 'No kisses sent yet — hold the orb on Home to share one'
                  : STRINGS.emptyKisses}
            </Text>
          </SurfaceCard>
        }
      />
        </>
      )}
      {shakeToast ? (
        <View style={styles.shakePill} pointerEvents="none" accessibilityLiveRegion="polite">
          <Text style={styles.shakePillTitle}>{shakeToast.message}</Text>
          {shakeToast.label ? (
            <Text style={styles.shakePillLabel}>{shakeToast.label}</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette, headingFont?: string, bodyFont?: string) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg, paddingHorizontal: 22, paddingTop: 34 },
    header: { marginBottom: 16 },
    brand: {
      color: colors.accent,
      fontSize: 13,
      letterSpacing: 2,
      textTransform: 'uppercase',
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    title: {
      color: colors.textPrimary,
      fontSize: 26,
      fontWeight: '600',
      marginTop: 4,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    sectionTabs: {
      flexDirection: 'row',
      backgroundColor: colors.surfaceRaised,
      borderRadius: radii.input,
      padding: 4,
      gap: 4,
      marginBottom: 10,
      borderWidth: 1,
      borderColor: colors.border,
    },
    sectionTab: { flex: 1, paddingVertical: 10, borderRadius: radii.input, alignItems: 'center' },
    sectionTabActive: { backgroundColor: colors.accent },
    sectionTabText: { color: colors.textSecondary, fontSize: 12, fontWeight: '700', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    sectionTabTextActive: { color: colors.onAccent },
    tabs: {
      flexDirection: 'row',
      backgroundColor: colors.surface,
      borderRadius: radii.card,
      padding: 5,
      gap: 4,
      borderWidth: 1,
      borderColor: colors.border,
    },
    tab: { flex: 1, paddingVertical: 11, borderRadius: radii.input, alignItems: 'center' },
    tabActive: { backgroundColor: colors.surfaceRaised },
    tabText: { color: colors.textSecondary, fontSize: 14, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    tabTextActive: { color: colors.textPrimary },
    actionRow: { flexDirection: 'row', gap: 10, marginTop: 12, alignItems: 'center' },
    playAll: {
      flex: 1,
      flexDirection: 'row',
      gap: 8,
      backgroundColor: colors.accent,
      borderRadius: radii.pill,
      paddingVertical: 12,
      paddingHorizontal: 16,
      alignItems: 'center',
      justifyContent: 'center',
      shadowColor: colors.accent,
      shadowOpacity: 0.2,
      shadowRadius: 8,
      shadowOffset: { width: 0, height: 3 },
      elevation: 2,
    },
    playAllActive: { opacity: 0.75 },
    playAllText: { color: colors.onAccent, fontWeight: '700', fontSize: 14, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    sleepToggle: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingVertical: 12,
      paddingHorizontal: 14,
      borderRadius: radii.pill,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    sleepToggleActive: {
      backgroundColor: colors.accentSoft,
      borderColor: colors.accent,
    },
    sleepToggleText: { color: colors.textSecondary, fontWeight: '600', fontSize: 13, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    sleepToggleTextActive: { color: colors.accent },
    emptyCard: {
      alignItems: 'center',
      paddingVertical: 32,
      paddingHorizontal: 24,
      marginTop: 14,
      gap: 14,
    },
    emptyHalo: {
      width: 68,
      height: 68,
      borderRadius: 34,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sleepPanel: {
      marginTop: 10,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      padding: 12,
      gap: 8,
    },
    sleepHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
    sleepTitle: { color: colors.textPrimary, fontSize: 13, fontWeight: '700', flex: 1, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    sleepStart: {
      borderRadius: 999,
      paddingHorizontal: 14,
      paddingVertical: 6,
      backgroundColor: colors.accent,
    },
    sleepStartActive: { backgroundColor: colors.danger },
    sleepStartText: { color: colors.onAccent, fontSize: 12, fontWeight: '700', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    sleepLabel: { color: colors.textSecondary, fontSize: 12, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    stepperRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
    stepper: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    stepButton: {
      width: 28,
      height: 28,
      borderRadius: 14,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceRaised,
      borderWidth: 1,
      borderColor: colors.border,
    },
    stepButtonText: { color: colors.textPrimary, fontSize: 16, fontWeight: '700', lineHeight: 18 },
    stepperValue: { color: colors.textPrimary, fontSize: 13, fontWeight: '600', minWidth: 28, textAlign: 'center' },
    timerChips: { flexDirection: 'row', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' },
    toggleRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
    listContent: { paddingTop: 12, paddingBottom: 32, gap: 12 },
    card: { padding: 18 },
    cardTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
    playButton: {
      width: 42,
      height: 42,
      borderRadius: 21,
      backgroundColor: colors.surfaceRaised,
      alignItems: 'center',
      justifyContent: 'center',
    },
    cardMeta: { flex: 1, gap: 4 },
    tagRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
    contextTag: { color: colors.accent, fontSize: 12, fontWeight: '700', textTransform: 'uppercase', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    duration: { color: colors.textSecondary, fontSize: 12, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    when: { color: colors.textMuted, fontSize: 12, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    keepsakeRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
    moodBadge: {
      color: colors.textPrimary,
      backgroundColor: colors.accentSoft,
      borderRadius: 999,
      overflow: 'hidden',
      paddingHorizontal: 8,
      paddingVertical: 2,
      fontSize: 11,
      fontWeight: '600',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    lockBadge: { color: colors.warning, fontSize: 11, fontWeight: '600' },
    note: { color: colors.textPrimary, fontSize: 15, lineHeight: 21, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    noteEmpty: { color: colors.textMuted, fontSize: 13, fontStyle: 'italic', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    statusRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2 },
    played: { color: colors.textMuted, fontSize: 11, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    star: { padding: 2 },
    keepsakeActions: { flexDirection: 'row', gap: 8, marginTop: 10, flexWrap: 'wrap' },
    editor: {
      marginTop: 10,
      paddingTop: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      gap: 6,
    },
    editorLabel: { color: colors.textSecondary, fontSize: 11, fontWeight: '700', textTransform: 'uppercase', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    editorChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
    editorChip: {
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceRaised,
      paddingHorizontal: 9,
      paddingVertical: 5,
    },
    editorChipActive: { backgroundColor: colors.accent, borderColor: colors.accent },
    editorChipText: { color: colors.textSecondary, fontSize: 11, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    editorChipTextActive: { color: colors.onAccent },
    actionsRow: { flexDirection: 'row', gap: 8, marginTop: 12 },
    smallButton: {
      backgroundColor: colors.surfaceRaised,
      borderRadius: radii.pill,
      paddingVertical: 8,
      paddingHorizontal: 14,
    },
    smallDanger: { backgroundColor: colors.danger },
    smallDangerText: { color: colors.onAccent },
    smallButtonText: { color: colors.textPrimary, fontSize: 13, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    deleteLink: { alignSelf: 'flex-end', marginTop: 8 },
    deleteLinkText: { color: colors.textSecondary, fontSize: 12, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    empty: {
      color: colors.textSecondary,
      fontSize: 16,
      lineHeight: 24,
      textAlign: 'center',
      ...(headingFont ? { fontFamily: headingFont } : {}),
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
