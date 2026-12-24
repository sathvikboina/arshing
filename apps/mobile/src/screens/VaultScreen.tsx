// Screen 3: Vault — Received / Sent / Favorites tabs, Play All with fade,
// per-clip favorite, manual retry (sent/failed) and confirmed delete.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { File, Paths } from 'expo-file-system';
import { BRAND } from '../branding/brand.config';
import { STRINGS } from '../i18n/en';
import { PlaybackController, type PlayableClip } from '../services/audio';
import { runtime } from '../services/runtime';
import type { ClipRow } from '../types/models';
import { SurfaceCard } from '../components/SurfaceCard';
import { StatusBadge, type ClipStatus } from '../components/StatusBadge';

type Tab = 'received' | 'sent' | 'favorites';

function clipFileUri(id: string): string {
  return new File(Paths.document, 'arsh', 'vault', `${id}.m4a`).uri;
}

function isPlayable(clip: ClipRow): boolean {
  return clip.audio_state === 'present' && clip.local_uri !== null;
}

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
      return { text: 'Waiting', tone: 'wait' };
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

function formatWhen(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (sameDay) return time;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} · ${time}`;
}

export default function VaultScreen() {
  const [snap, setSnap] = useState(() => runtime.getSnapshot());
  const [clips, setClips] = useState<ClipRow[]>([]);
  const [tab, setTab] = useState<Tab>('received');
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [playAllActive, setPlayAllActive] = useState(false);

  const playbackRef = useRef<PlaybackController | null>(null);
  if (!playbackRef.current) playbackRef.current = new PlaybackController();

  useEffect(() => runtime.subscribe(setSnap), []);

  useEffect(() => {
    const playback = playbackRef.current;
    return () => {
      void playback?.stop();
    };
  }, []);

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
      filtered.filter(isPlayable).map<PlayableClip>((c) => ({
        id: c.id,
        uri: clipFileUri(c.id),
      })),
    [filtered]
  );

  const onTrackChange = useCallback((id: string | null) => {
    setPlayingId(id);
    if (id) {
      void runtime.markPlayed(id).catch(() => undefined);
    }
  }, []);

  const stopPlayback = useCallback(async () => {
    await playbackRef.current?.stop();
    setPlayingId(null);
    setPlayAllActive(false);
  }, []);

  const onPlayOne = useCallback(
    async (clip: ClipRow) => {
      if (!isPlayable(clip)) return;
      const playback = playbackRef.current!;
      if (playingId === clip.id && !playAllActive) {
        await stopPlayback();
        return;
      }
      setPlayAllActive(false);
      await playback.playSingle(
        { id: clip.id, uri: clipFileUri(clip.id) },
        { onTrackChange }
      );
    },
    [onTrackChange, playAllActive, playingId, stopPlayback]
  );

  const onPlayAll = useCallback(async () => {
    if (playAllActive) {
      await stopPlayback();
      return;
    }
    if (playableInTab.length === 0) return;
    setPlayAllActive(true);
    await playbackRef.current!.playAll(playableInTab, {
      onTrackChange,
      onFinishAll: () => {
        setPlayAllActive(false);
        setPlayingId(null);
      },
    });
  }, [onTrackChange, playAllActive, playableInTab, stopPlayback]);

  const onToggleFavorite = useCallback(async (clip: ClipRow) => {
    await runtime.toggleFavorite(clip.id, clip.is_favorite !== 1);
    await reload();
  }, [reload]);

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
        'Delete this clip?',
        'It will be removed from this phone and will not come back from your partner.',
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Delete',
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
    return (
      <SurfaceCard style={styles.card}>
        <View style={styles.cardTop}>
          <Pressable
            style={[styles.playButton, !playable && styles.disabled]}
            onPress={() => void onPlayOne(item)}
            disabled={!playable}
          >
            <Text style={styles.playIcon}>{isPlaying && !playAllActive ? '■' : '▶'}</Text>
          </Pressable>
          <View style={styles.cardMeta}>
            <View style={styles.tagRow}>
              <Text style={styles.contextTag}>{item.context_tag || 'Clip'}</Text>
              <Text style={styles.duration}>{formatDuration(item.duration_ms)}</Text>
              <Text style={styles.when}>{formatWhen(item.created_at)}</Text>
            </View>
            {item.memory_note ? (
              <Text style={styles.note}>{item.memory_note}</Text>
            ) : (
              <Text style={styles.noteEmpty}>No note</Text>
            )}
            <View style={styles.statusRow}>
              <StatusBadge status={badgeStatus(status.text)} />
              {item.played_count > 0 && (
                <Text style={styles.played}>Played {item.played_count}×</Text>
              )}
            </View>
          </View>
          <Pressable
            style={styles.star}
            onPress={() => void onToggleFavorite(item)}
            hitSlop={8}
          >
            <Text style={[styles.starText, item.is_favorite === 1 && styles.starOn]}>
              {item.is_favorite === 1 ? '★' : '☆'}
            </Text>
          </Pressable>
        </View>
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
              <Text style={styles.smallButtonText}>{STRINGS.delete}</Text>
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

      <Pressable
        style={[
          styles.playAll,
          playableInTab.length === 0 && styles.disabled,
          playAllActive && styles.playAllActive,
        ]}
        onPress={() => void onPlayAll()}
        disabled={playableInTab.length === 0}
      >
        <Text style={styles.playAllText}>
          {playAllActive ? STRINGS.stop : `${STRINGS.playAll} (${playableInTab.length})`}
        </Text>
      </Pressable>

      <FlatList
        data={filtered}
        keyExtractor={(item) => item.id}
        renderItem={renderClip}
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          <Text style={styles.empty}>
            {tab === 'favorites'
              ? 'No favorites yet. Tap the star on a clip you want to keep close.'
              : tab === 'sent'
                ? 'Nothing sent yet. Hold the orb on Home to record.'
                : 'No received clips yet. They will appear here after syncing.'}
          </Text>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, paddingHorizontal: 22, paddingTop: 34 },
  header: { marginBottom: 20 },
  brand: {
    color: '#C89D72',
    fontSize: 13,
    letterSpacing: 2,
    textTransform: 'uppercase',
  },
  title: { color: '#F2F0E8', fontSize: 26, fontWeight: '600', marginTop: 4 },
  tabs: {
    flexDirection: 'row',
    backgroundColor: '#171D19',
    borderRadius: 14,
    padding: 5,
    gap: 4,
  },
  tab: { flex: 1, paddingVertical: 11, borderRadius: 10, alignItems: 'center' },
  tabActive: { backgroundColor: '#2B342F' },
  tabText: { color: '#AAB4AA', fontSize: 14, fontWeight: '600' },
  tabTextActive: { color: '#F2F0E8' },
  playAll: {
    marginTop: 12,
    backgroundColor: '#C89D72',
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
  },
  playAllActive: { backgroundColor: '#8a6a4a' },
  playAllText: { color: '#101513', fontWeight: '700', fontSize: 15 },
  listContent: { paddingTop: 14, paddingBottom: 32, gap: 12 },
  card: {
    backgroundColor: '#19201C',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: '#303A34',
  },
  cardTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  playButton: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#2B342F',
    alignItems: 'center',
    justifyContent: 'center',
  },
  playIcon: { color: '#C89D72', fontSize: 16 },
  cardMeta: { flex: 1, gap: 4 },
  tagRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  contextTag: { color: '#C89D72', fontSize: 12, fontWeight: '700', textTransform: 'uppercase' },
  duration: { color: '#AAB4AA', fontSize: 12 },
  when: { color: '#737F74', fontSize: 12 },
  note: { color: '#F2F0E8', fontSize: 15, lineHeight: 20 },
  noteEmpty: { color: '#737F74', fontSize: 13, fontStyle: 'italic' },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2 },
  badge: {
    fontSize: 11,
    fontWeight: '700',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    overflow: 'hidden',
  },
  badge_ok: { color: '#8EB79A', backgroundColor: '#25382D' },
  badge_wait: { color: '#C89D72', backgroundColor: '#2b241a' },
  badge_warn: { color: '#ffd27a', backgroundColor: '#302816' },
  badge_bad: { color: '#E29A8F', backgroundColor: '#321c1c' },
  played: { color: '#737F74', fontSize: 11 },
  star: { padding: 2 },
  starText: { color: '#737F74', fontSize: 22 },
  starOn: { color: '#C89D72' },
  actionsRow: { flexDirection: 'row', gap: 8, marginTop: 12 },
  smallButton: {
    backgroundColor: '#2B342F',
    borderRadius: 9,
    paddingVertical: 8,
    paddingHorizontal: 14,
  },
  smallDanger: { backgroundColor: '#3a2222' },
  smallButtonText: { color: '#F2F0E8', fontSize: 13, fontWeight: '600' },
  deleteLink: { alignSelf: 'flex-end', marginTop: 8 },
  deleteLinkText: { color: '#AAB4AA', fontSize: 12 },
  empty: { color: '#AAB4AA', fontSize: 14, lineHeight: 20, textAlign: 'center', marginTop: 32 },
  disabled: { opacity: 0.4 },
});
