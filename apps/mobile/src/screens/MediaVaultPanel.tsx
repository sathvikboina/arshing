// Phase 3/3.1 Moments vault panel. Media is stored only in app-private
// `arsh/kisses`. Imported media and sealed parcels never enter WebRTC/DO
// manifest sync; camera-captured Moments (photoInstants) sync P2P to the
// partner, while everything else moves only via explicit password-protected
// .arsh parcels (10+ char password).
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  Directory,
  File,
  Paths,
  type PickMultipleFilesResult,
  type PickSingleFileResult,
} from 'expo-file-system';
import { ParcelError } from '../backup/parcel';
import { BRAND } from '../branding/brand.config';
import PhotoInstantSheet from './PhotoInstantSheet';
import { MAX_MEDIA_FILE_BYTES, MOOD_TAGS, TIME_OF_DAY_TAGS, type MoodTag, type TimeOfDayTag } from '../types/models';
import type { MediaItemRow } from '../storage/db';
import { runtime } from '../services/runtime';
import { MOOD_TAG_META, formatFriendlyTimestamp } from '../utils/keepsakeMeta';
import { parseMediaFileName } from '../utils/media';
import { PlayIcon, StarIcon } from '../components/Icons';
import { SurfaceCard } from '../components/SurfaceCard';
import { STRINGS } from '../i18n/en';
import { useTheme } from '../theme/ThemeProvider';
import { radii, type Palette } from '../theme/tokens';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function describeParcelError(err: unknown): string {
  if (err instanceof ParcelError) {
    switch (err.code) {
      case 'PASSWORD_TOO_SHORT':
        return 'Parcel password must be at least 10 characters.';
      case 'UNSUPPORTED_KDF_PARAMS':
        return 'Unsupported parcel KDF parameters. This file cannot be opened safely.';
      case 'DECRYPTION_FAILED':
        return 'Wrong password, or the parcel is corrupted/tampered.';
      case 'ZIP_BOMB_LIMIT':
        return 'Parcel exceeds safe extraction limits.';
      case 'ENTRY_TOO_LARGE':
        return 'A parcel item is larger than the allowed limit.';
      case 'UNSAFE_ZIP_ENTRY':
        return 'Parcel contains an unsafe or unexpected path and was rejected.';
      case 'INVALID_MAGIC':
      case 'INVALID_HEADER':
        return `That file is not a valid ${BRAND.displayName} keepsake parcel.`;
      case 'MISSING_REQUIRED_ENTRY':
        return 'Parcel is missing required media or manifest entries.';
      case 'INVALID_MANIFEST':
        return 'Parcel metadata is invalid and was rejected.';
      case 'UNSUPPORTED_MEDIA':
        return 'Parcel contains unsupported media bytes.';
      case 'CHECKSUM_MISMATCH':
      case 'SIZE_MISMATCH':
        return 'Parcel media failed integrity checks.';
      case 'TOO_MANY_ENTRIES':
        return 'Parcel contains too many items.';
    }
  }
  return err instanceof Error ? err.message : 'Media operation failed.';
}

function mediaFileUri(fileName: string): string | null {
  // Validate through the shared confinement parser, then build the URI from
  // the fixed app-private `arsh/kisses` directory only.
  const parsed = parseMediaFileName(fileName);
  if (!parsed) return null;
  return new File(Paths.document, 'arsh', 'kisses', parsed.fileName).uri;
}

function mediaFile(fileName: string): File | null {
  const parsed = parseMediaFileName(fileName);
  if (!parsed) return null;
  return new File(Paths.document, 'arsh', 'kisses', parsed.fileName);
}

function mediaStatusLabel(item: MediaItemRow): string {
  if (item.direction === 'received') return 'Received';
  switch (item.sync_state) {
    case 'queued':
      return 'Queued to send';
    case 'sending':
      return 'Sending…';
    case 'delivered':
      return 'Delivered';
    case 'failed':
      return 'Not delivered';
    default:
      return 'Added';
  }
}

export default function MediaVaultPanel() {
  const [snap, setSnap] = useState(() => runtime.getSnapshot());
  const [items, setItems] = useState<MediaItemRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [cameraOpen, setCameraOpen] = useState(false);
  const photoInstantsEnabled = BRAND.features.photoInstants && BRAND.features.mediaVault;
  const { colors, fonts } = useTheme();
  const styles = useMemo(
    () => makeStyles(colors, fonts.heading, fonts.body),
    [colors, fonts.heading, fonts.body]
  );

  useEffect(() => runtime.subscribe(setSnap), []);

  const reload = useCallback(async () => {
    setItems(await runtime.getMediaItems());
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, snap.mediaVersion]);

  const totalBytes = useMemo(
    () => items.reduce((sum, item) => sum + item.file_size_bytes, 0),
    [items]
  );

  const fail = (err: unknown) => setError(describeParcelError(err));

  const onImportFiles = async () => {
    setError(null);
    setStatus(null);
    let picked: PickMultipleFilesResult;
    try {
      picked = await File.pickFileAsync({
        multipleFiles: true,
        mimeTypes: ['image/*', 'video/*'],
      });
    } catch {
      setStatus('Import canceled.');
      return;
    }
    if (picked.canceled || !picked.result) return;
    setBusy(true);
    let imported = 0;
    let skipped = 0;
    let firstError: string | null = null;
    try {
      for (const file of picked.result) {
        try {
          if (file.size > MAX_MEDIA_FILE_BYTES) throw new Error('MEDIA_FILE_TOO_LARGE');
          const bytes = await file.bytes();
          await runtime.importLocalMedia(bytes, {
            declaredFileName: file.name,
            note: '',
          });
          imported += 1;
        } catch (err) {
          skipped += 1;
          if (!firstError) firstError = describeParcelError(err);
        }
      }
      setStatus(
        `Imported ${imported} media item${imported === 1 ? '' : 's'}${
          skipped > 0 ? `; ${skipped} skipped` : ''
        }.`
      );
      if (firstError) setError(firstError);
    } finally {
      setBusy(false);
    }
  };

  const onSeal = async (kind: 'FULL_VAULT' | 'SINGLE_KISS', singleId?: string) => {
    setError(null);
    setStatus(null);
    if (passphrase.length < 10) {
      setError('Parcel password must be at least 10 characters.');
      return;
    }
    if (kind === 'FULL_VAULT' && items.length === 0) {
      setStatus('No photos or videos to seal yet.');
      return;
    }
    let targetDir: Directory;
    try {
      targetDir = await Directory.pickDirectoryAsync();
    } catch {
      setStatus('Export canceled.');
      return;
    }
    setBusy(true);
    try {
      // Let the spinner paint before synchronous PBKDF2 (600k iterations).
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const result = await runtime.exportMediaParcel(
        kind,
        passphrase,
        singleId ? [singleId] : undefined
      );
      const outFile = targetDir.createFile(result.fileName, 'application/octet-stream');
      await outFile.write(result.bytes);
      setStatus(
        `Sealed ${result.itemCount} item${result.itemCount === 1 ? '' : 's'} into ${result.fileName} (${formatBytes(result.bytes.byteLength)}).`
      );
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const onOpenParcel = async () => {
    setError(null);
    setStatus(null);
    if (passphrase.length < 10) {
      setError('Parcel password must be at least 10 characters.');
      return;
    }
    let picked: PickSingleFileResult;
    try {
      picked = await File.pickFileAsync({ multipleFiles: false });
    } catch {
      setStatus('Import canceled.');
      return;
    }
    if (picked.canceled || !picked.result) return;
    setBusy(true);
    try {
      const bytes = await picked.result.bytes();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const res = await runtime.importMediaParcel(bytes, passphrase);
      setStatus(
        `Opened ${res.kind === 'SINGLE_KISS' ? 'kiss' : 'vault'} parcel: imported ${res.importedCount}, skipped ${res.skippedDuplicates} duplicate${res.skippedDuplicates === 1 ? '' : 's'}${
          res.importedPresets > 0 ? `, restored ${res.importedPresets} mix preset${res.importedPresets === 1 ? '' : 's'}` : ''
        }.`
      );
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const onToggleFavorite = async (item: MediaItemRow) => {
    await runtime.updateMediaItem(item.id, { isFavorite: item.is_favorite !== 1 });
  };

  const onToggleLock = async (item: MediaItemRow) => {
    await runtime.updateMediaItem(item.id, { isClipLocked: item.is_clip_locked !== 1 });
  };

  const onChangeMood = async (item: MediaItemRow, moodTag: MoodTag) => {
    await runtime.updateMediaItem(item.id, { moodTag });
  };

  const onChangeTime = async (item: MediaItemRow, timeOfDayTag: TimeOfDayTag) => {
    await runtime.updateMediaItem(item.id, { timeOfDayTag });
  };

  const onSaveNote = async (item: MediaItemRow) => {
    await runtime.updateMediaItem(item.id, { note: noteDraft });
    setEditingId(null);
  };

  const onDelete = (item: MediaItemRow) => {
    Alert.alert(
      STRINGS.deleteMomentTitle,
      STRINGS.deleteForBothNote,
      [
        { text: STRINGS.cancel, style: 'cancel' },
        {
          text: STRINGS.delete,
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            setError(null);
            void runtime
              .deleteMediaItem(item.id)
              .then(() => setStatus(STRINGS.momentDeleted))
              .catch(fail)
              .finally(() => setBusy(false));
          },
        },
      ]
    );
  };

  const onPreviewVideo = async (item: MediaItemRow) => {
    const file = mediaFile(item.file_name);
    if (!file) return;
    try {
      const can = await File.canPreview(file);
      if (!can) {
        Alert.alert(
          'Video stored locally',
          'This device has no preview handler for this video. You can still seal it into a parcel.'
        );
        return;
      }
      await File.preview(file);
    } catch {
      Alert.alert('Preview unavailable', 'The video is safely stored in your local vault.');
    }
  };

  return (
    <>
    <ScrollView contentContainerStyle={styles.content}>
      <SurfaceCard style={styles.card}>
        <View style={styles.summaryHeader}>
          <View style={{ flex: 1 }}>
            <Text style={styles.cardTitle}>Moments</Text>
            <Text style={styles.caption}>
              {items.length} item{items.length === 1 ? '' : 's'} · {formatBytes(totalBytes)} ·
              stored only on this phone
            </Text>
          </View>
          <View style={styles.summaryActions}>
            {photoInstantsEnabled && (
              <Pressable
                style={styles.button}
                onPress={() => setCameraOpen(true)}
                disabled={busy}
                accessibilityLabel="Open Moments camera"
              >
                <Text style={styles.buttonText}>Moments</Text>
              </Pressable>
            )}
            <Pressable style={styles.button} onPress={() => void onImportFiles()} disabled={busy}>
              <Text style={styles.buttonText}>Import</Text>
            </Pressable>
          </View>
        </View>
        <Text style={styles.caption}>
          {photoInstantsEnabled
            ? 'Moments you capture (photos and short videos) travel directly to your partner over the encrypted connection and stay in both vaults. Other photos and videos never auto-sync; move them only with an explicit encrypted .arsh parcel using a password of at least 10 characters.'
            : 'Photos and videos never auto-sync. Move them only with an explicit encrypted .arsh parcel using a password of at least 10 characters.'}
        </Text>

        <TextInput
          style={styles.input}
          value={passphrase}
          onChangeText={setPassphrase}
          placeholder="Parcel password (10+ characters)"
          placeholderTextColor={colors.textMuted}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
        />
        <View style={styles.buttonRow}>
          <Pressable
            style={[styles.button, styles.flex, (busy || items.length === 0) && styles.disabled]}
            onPress={() => void onSeal('FULL_VAULT')}
            disabled={busy || items.length === 0}
          >
            <Text style={styles.buttonText}>Seal full vault</Text>
          </Pressable>
          <Pressable
            style={[styles.button, styles.secondary, styles.flex, busy && styles.disabled]}
            onPress={() => void onOpenParcel()}
            disabled={busy}
          >
            <Text style={styles.secondaryButtonText}>Open parcel</Text>
          </Pressable>
        </View>
        {busy && <ActivityIndicator color={colors.accent} />}
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {status ? <Text style={styles.status}>{status}</Text> : null}
      </SurfaceCard>

      {items.length === 0 && (
        <Text style={styles.empty}>
          {photoInstantsEnabled
            ? STRINGS.emptyMoments
            : 'No moments yet — import from this phone or open a sealed .arsh parcel from your partner'}
        </Text>
      )}

      {items.map((item) => {
        const uri = mediaFileUri(item.file_name);
        const editing = editingId === item.id;
        return (
          <SurfaceCard key={item.id} style={styles.card}>
            {item.media_type === 'photo' && uri ? (
              <Image source={{ uri }} style={styles.photo} resizeMode="cover" />
            ) : (
              <Pressable
                style={styles.videoPreview}
                onPress={() => void onPreviewVideo(item)}
              >
                <PlayIcon size={24} color={colors.accent} />
                <Text style={styles.videoLabel}>
                  {item.media_type === 'video' ? 'Video clip' : 'Media'} ·{' '}
                  {formatBytes(item.file_size_bytes)}
                </Text>
                <Text style={styles.videoHint}>Tap to preview with your device viewer</Text>
              </Pressable>
            )}

            <View style={styles.itemHeader}>
              <View style={styles.itemMeta}>
                <Text style={styles.itemTitle}>
                  {item.media_type === 'photo' ? 'Photo Moment' : 'Video Moment'}
                </Text>
                <Text style={styles.itemWhen}>
                  {formatFriendlyTimestamp(item.created_at_ms)}
                </Text>
                <View style={styles.badgeRow}>
                  <Text style={styles.moodBadge}>
                    {MOOD_TAG_META[item.mood_tag].emoji} {MOOD_TAG_META[item.mood_tag].label}
                  </Text>
                  <Text style={styles.timeBadge}>{item.time_of_day_tag}</Text>
                  {item.media_type === 'video' && item.is_muted === 1 && (
                    <Text style={styles.timeBadge}>Muted</Text>
                  )}
                  {item.is_clip_locked === 1 && (
                    <Text style={styles.lockBadge}>🔒 Locked</Text>
                  )}
                </View>
              </View>
              <Pressable onPress={() => void onToggleFavorite(item)} hitSlop={8}>
                <StarIcon
                  size={20}
                  color={item.is_favorite === 1 ? colors.accent : colors.textMuted}
                  filled={item.is_favorite === 1}
                />
              </Pressable>
            </View>

            {item.note ? (
              <Text style={styles.note}>{item.note}</Text>
            ) : (
              <Text style={styles.noteEmpty}>No note yet</Text>
            )}

            <View style={styles.actionRow}>
              {item.direction === 'sent' && item.sync_state === 'failed' && (
                <Text style={styles.failedText}>{mediaStatusLabel(item)}</Text>
              )}
              {item.direction === 'sent' &&
                item.sync_state === 'failed' && (
                  <Pressable
                    style={styles.smallButton}
                    onPress={() => {
                      setBusy(true);
                      setError(null);
                      void runtime
                        .retryMediaItem(item.id)
                        .then(() => setStatus('Moment queued to send again.'))
                        .catch(fail)
                        .finally(() => setBusy(false));
                    }}
                  >
                    <Text style={styles.smallButtonText}>Retry send</Text>
                  </Pressable>
                )}
              <Pressable
                style={styles.smallButton}
                onPress={() => {
                  setEditingId(editing ? null : item.id);
                  setNoteDraft(item.note);
                }}
              >
                <Text style={styles.smallButtonText}>{editing ? 'Done' : 'Edit'}</Text>
              </Pressable>
              <Pressable style={styles.smallButton} onPress={() => void onToggleLock(item)}>
                <Text style={styles.smallButtonText}>
                  {item.is_clip_locked === 1 ? 'Unlock' : 'Lock'}
                </Text>
              </Pressable>
              <Pressable
                style={[styles.smallButton, busy && styles.disabled]}
                onPress={() => void onSeal('SINGLE_KISS', item.id)}
                disabled={busy}
              >
                <Text style={styles.smallButtonText}>Seal kiss</Text>
              </Pressable>
              <Pressable
                style={[styles.smallButton, styles.smallDanger, busy && styles.disabled]}
                onPress={() => onDelete(item)}
                disabled={busy}
              >
                <Text style={[styles.smallButtonText, styles.smallDangerText]}>
                  {STRINGS.delete}
                </Text>
              </Pressable>
            </View>

            {editing && (
              <View style={styles.editor}>
                <Text style={styles.editorLabel}>Note</Text>
                <TextInput
                  style={styles.input}
                  value={noteDraft}
                  onChangeText={setNoteDraft}
                  placeholder="A little memory note (max 120 chars)"
                  placeholderTextColor={colors.textMuted}
                  maxLength={120}
                />
                <Pressable
                  style={[styles.button, styles.secondary]}
                  onPress={() => void onSaveNote(item)}
                >
                  <Text style={styles.secondaryButtonText}>Save note</Text>
                </Pressable>
                <Text style={styles.editorLabel}>Mood</Text>
                <View style={styles.chips}>
                  {MOOD_TAGS.map((mood) => {
                    const selected = item.mood_tag === mood;
                    return (
                      <Pressable
                        key={mood}
                        style={[styles.chip, selected && styles.chipActive]}
                        onPress={() => void onChangeMood(item, mood)}
                      >
                        <Text style={[styles.chipText, selected && styles.chipTextActive]}>
                          {MOOD_TAG_META[mood].emoji} {MOOD_TAG_META[mood].label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Text style={styles.editorLabel}>Time of day</Text>
                <View style={styles.chips}>
                  {TIME_OF_DAY_TAGS.map((tag) => {
                    const selected = item.time_of_day_tag === tag;
                    return (
                      <Pressable
                        key={tag}
                        style={[styles.chip, selected && styles.chipActive]}
                        onPress={() => void onChangeTime(item, tag)}
                      >
                        <Text style={[styles.chipText, selected && styles.chipTextActive]}>
                          {tag}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            )}
          </SurfaceCard>
        );
      })}
    </ScrollView>
    {photoInstantsEnabled && (
      <PhotoInstantSheet
        visible={cameraOpen}
        onClose={() => setCameraOpen(false)}
        onDone={(message) => {
          setError(null);
          setStatus(message);
        }}
      />
    )}
    </>
  );
}

const makeStyles = (colors: Palette, headingFont?: string, bodyFont?: string) =>
  StyleSheet.create({
    content: { paddingBottom: 36, gap: 12 },
    card: { gap: 10, padding: 16, borderRadius: radii.card },
    summaryHeader: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 12,
    },
    summaryActions: { flexDirection: 'row', gap: 6, flexShrink: 0 },
    cardTitle: {
      color: colors.textPrimary,
      fontSize: 16,
      fontWeight: '600',
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    caption: { color: colors.textSecondary, fontSize: 12, lineHeight: 18, flexShrink: 1, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    input: {
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: radii.input,
      color: colors.textPrimary,
      backgroundColor: colors.surfaceRaised,
      paddingHorizontal: 12,
      paddingVertical: 10,
    },
    button: {
      backgroundColor: colors.accent,
      borderRadius: radii.pill,
      paddingVertical: 10,
      paddingHorizontal: 14,
      alignItems: 'center',
    },
    secondary: {
      backgroundColor: colors.surfaceRaised,
      borderWidth: 1,
      borderColor: colors.border,
    },
    buttonRow: { flexDirection: 'row', gap: 8 },
    flex: { flex: 1 },
    buttonText: { color: colors.onAccent, fontSize: 13, fontWeight: '700', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    secondaryButtonText: { color: colors.textPrimary, fontSize: 13, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    disabled: { opacity: 0.4 },
    error: { color: colors.danger, fontSize: 12, lineHeight: 17, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    status: { color: colors.textSecondary, fontSize: 12, lineHeight: 17, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    empty: {
      color: colors.textSecondary,
      fontSize: 17,
      lineHeight: 25,
      textAlign: 'center',
      marginTop: 20,
      paddingHorizontal: 12,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    photo: {
      width: '100%',
      height: 200,
      borderRadius: radii.button,
      backgroundColor: colors.surfaceRaised,
    },
    videoPreview: {
      minHeight: 120,
      borderRadius: radii.button,
      backgroundColor: colors.surfaceRaised,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      padding: 12,
    },
    videoLabel: { color: colors.textPrimary, fontSize: 13, fontWeight: '700', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    videoHint: { color: colors.textMuted, fontSize: 11, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    itemHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
    itemMeta: { flex: 1, gap: 5 },
    itemTitle: { color: colors.textPrimary, fontSize: 14, fontWeight: '700', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    itemWhen: { color: colors.textMuted, fontSize: 12, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    failedText: { color: colors.danger, fontSize: 12, fontWeight: '700', alignSelf: 'center', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    badgeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' },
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
    timeBadge: { color: colors.textSecondary, fontSize: 11, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    lockBadge: { color: colors.warning, fontSize: 11, fontWeight: '600' },
    note: { color: colors.textPrimary, fontSize: 14, lineHeight: 20, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    noteEmpty: { color: colors.textMuted, fontSize: 12, fontStyle: 'italic', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    actionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 2 },
    smallButton: {
      backgroundColor: colors.surfaceRaised,
      borderRadius: radii.pill,
      paddingVertical: 7,
      paddingHorizontal: 12,
    },
    smallDanger: { backgroundColor: colors.danger },
    smallDangerText: { color: colors.onAccent },
    smallButtonText: { color: colors.textPrimary, fontSize: 12, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    editor: {
      marginTop: 6,
      paddingTop: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      gap: 8,
    },
    editorLabel: {
      color: colors.textSecondary,
      fontSize: 11,
      fontWeight: '700',
      textTransform: 'uppercase',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
    chip: {
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceRaised,
      paddingHorizontal: 9,
      paddingVertical: 5,
    },
    chipActive: { backgroundColor: colors.accent, borderColor: colors.accent },
    chipText: { color: colors.textSecondary, fontSize: 11, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    chipTextActive: { color: colors.onAccent },
  });
