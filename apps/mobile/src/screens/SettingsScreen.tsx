// Screen 4: Settings — storage meter, opt-in 90-day audio reclaim, Clear Local
// Jar (keeps pairing), encrypted .arshbak backup/restore, phone-change Relink,
// tombstone diagnostics, and privacy policy.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Directory, File } from 'expo-file-system';
import * as Linking from 'expo-linking';
import { ArshbakError } from '../backup/arshbak';
import { ParcelError } from '../backup/parcel';
import { BRAND } from '../branding/brand.config';
import { STRINGS } from '../i18n/en';
import { runtime } from '../services/runtime';
import { preferences, type AppPreferences } from '../services/preferences';
import type { MixPresetRow } from '../storage/db';
import { ChevronRightIcon } from '../components/Icons';
import { SurfaceCard } from '../components/SurfaceCard';
import { useTheme } from '../theme/ThemeProvider';
import { MOOD_TAGS, type MoodTag } from '../types/models';
import { radii, type Palette } from '../theme/tokens';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function describeBackupError(err: unknown): string {
  if (err instanceof ArshbakError) {
    switch (err.code) {
      case 'PASSWORD_TOO_SHORT':
        return 'Backup password must be at least 10 characters.';
      case 'UNSUPPORTED_KDF_PARAMS':
        return 'Unsupported KDF parameters (UNSUPPORTED_KDF_PARAMS). This backup cannot be restored safely.';
      case 'DECRYPTION_FAILED':
        return 'Wrong password, or the backup is corrupted/tampered (DECRYPTION_FAILED).';
      case 'ZIP_BOMB_LIMIT':
        return 'Backup exceeds safe extraction limits (ZIP_BOMB_LIMIT).';
      case 'ENTRY_TOO_LARGE':
        return 'Backup contains an entry larger than allowed (ENTRY_TOO_LARGE).';
      case 'UNSAFE_ZIP_ENTRY':
        return 'Backup contains an unsafe ZIP entry and was rejected.';
      case 'INVALID_MAGIC':
      case 'INVALID_HEADER':
        return `That file is not a valid ${BRAND.displayName} backup.`;
      case 'MISSING_REQUIRED_ENTRY':
        return 'Backup is missing required metadata entries.';
      case 'TOO_MANY_ENTRIES':
        return 'Backup contains too many audio entries.';
    }
  }
  return err instanceof Error ? err.message : 'Backup operation failed.';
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

export interface RelinkNavigationPayload {
  qrPayload: string;
  inviteExpiresAt: number;
}

export default function SettingsScreen({
  onRelinkRequested,
}: {
  onRelinkRequested?: (payload: RelinkNavigationPayload) => void;
} = {}) {
  const [snap, setSnap] = useState(() => runtime.getSnapshot());
  const [audioBytes, setAudioBytes] = useState(0);
  const [warnBytes, setWarnBytes] = useState(262_144_000);
  const [tombstones, setTombstones] = useState<{
    count: number;
    warn20k: boolean;
    ledger50k: boolean;
  }>({ count: 0, warn20k: false, ledger50k: false });
  const [password, setPassword] = useState('');
  const [parcelPassphrase, setParcelPassphrase] = useState('');
  const [exportOpen, setExportOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [confirm, setConfirm] = useState<'reclaim' | 'clear' | 'relink' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<AppPreferences>(() => preferences.get());
  const [presets, setPresets] = useState<MixPresetRow[]>([]);
  const [presetTitle, setPresetTitle] = useState('');
  const [presetMoods, setPresetMoods] = useState<MoodTag[]>([]);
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

  const reload = useCallback(async () => {
    if (!runtime.db) return;
    const [bytes, profile, tombs] = await Promise.all([
      runtime.db.getAudioStorageBytes(),
      runtime.db.getCoupleProfile(),
      runtime.manifest.getTombstoneStatus(),
    ]);
    setAudioBytes(bytes);
    setWarnBytes(profile?.storage_warn_bytes ?? 262_144_000);
    setTombstones(tombs);
    if (BRAND.features.keepsakeV11 && runtime.db) {
      setPresets(await runtime.getMixPresets());
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, snap.clipsVersion]);

  const checkPassword = (): boolean => {
    if (password.length < 10) {
      setError('PASSWORD_TOO_SHORT: password must be at least 10 characters.');
      return false;
    }
    return true;
  };

  const run = async (label: string, fn: () => Promise<string | void>) => {
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      const msg = await fn();
      if (msg) setStatus(msg);
      await reload();
    } catch (e) {
      setError(describeBackupError(e));
    } finally {
      setBusy(false);
    }
  };

  const onConfirmReclaim = async () => {
    setConfirm(null);
    await run('reclaim', async () => {
      const count = await runtime.reclaimOldClips(90);
      return count > 0
        ? `Reclaimed audio from ${count} clip${count === 1 ? '' : 's'} older than 90 days. Metadata was kept.`
        : 'No clips older than 90 days needed reclaiming.';
    });
  };

  const onConfirmClear = async () => {
    setConfirm(null);
    await run('clear', async () => {
      await runtime.clearLocalJar();
      return 'Local jar cleared. Your pairing is still active.';
    });
  };

  const onExport = async () => {
    if (!checkPassword()) return;
    await run('export', async () => {
      // Pick the destination folder first (Android SAF) so canceling avoids
      // running 600k PBKDF2 iterations and backups survive uninstall.
      let targetDir: Directory;
      try {
        targetDir = await Directory.pickDirectoryAsync();
      } catch {
        return 'Export canceled.';
      }
      // Let the ActivityIndicator paint before synchronous PBKDF2 (600k iterations).
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const { fileName, bytes } = await runtime.exportBackup(password);
      const outFile = targetDir.createFile(fileName, 'application/octet-stream');
      await outFile.write(bytes);
      return `Encrypted backup saved as ${fileName} (${formatBytes(bytes.byteLength)}).`;
    });
  };

  const onRestore = async () => {
    if (!checkPassword()) return;
    await run('restore', async () => {
      const picked = await File.pickFileAsync({ multipleFiles: false });
      if (picked.canceled || !picked.result) return;
      const bytes = await picked.result.bytes();
      // Let the ActivityIndicator paint before synchronous PBKDF2 (600k iterations).
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const res = await runtime.restoreBackup(bytes, password);
      return `Restored ${res.restoredClips} clips and ${res.tombstones} tombstones.`;
    });
  };

  const onSealParcel = async () => {
    setError(null);
    setStatus(null);
    if (parcelPassphrase.length < 10) {
      setError('Parcel password must be at least 10 characters.');
      return;
    }
    const items = await runtime.getMediaItems();
    if (items.length === 0) {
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
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const result = await runtime.exportMediaParcel('FULL_VAULT', parcelPassphrase);
      const outFile = targetDir.createFile(result.fileName, 'application/octet-stream');
      await outFile.write(result.bytes);
      setStatus(
        `Sealed ${result.itemCount} item${result.itemCount === 1 ? '' : 's'} into ${result.fileName} (${formatBytes(result.bytes.byteLength)}).`
      );
    } catch (err) {
      setError(describeParcelError(err));
    } finally {
      setBusy(false);
    }
  };

  const onOpenParcel = async () => {
    setError(null);
    setStatus(null);
    if (parcelPassphrase.length < 10) {
      setError('Parcel password must be at least 10 characters.');
      return;
    }
    let picked;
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
      const res = await runtime.importMediaParcel(bytes, parcelPassphrase);
      setStatus(
        `Opened ${res.kind === 'SINGLE_KISS' ? 'kiss' : 'vault'} parcel: imported ${res.importedCount}, skipped ${res.skippedDuplicates} duplicate${res.skippedDuplicates === 1 ? '' : 's'}${
          res.importedPresets > 0
            ? `, restored ${res.importedPresets} mix preset${res.importedPresets === 1 ? '' : 's'}`
            : ''
        }.`
      );
    } catch (err) {
      setError(describeParcelError(err));
    } finally {
      setBusy(false);
    }
  };

  const onRelink = async () => {
    setConfirm(null);
    await run('relink', async () => {
      const res = await runtime.relink();
      if (onRelinkRequested) {
        onRelinkRequested({ qrPayload: res.qrPayload, inviteExpiresAt: res.inviteExpiresAt });
        return 'Old room revoked. Scan the new QR on your partner’s phone within 15 minutes.';
      }
      return 'Relinked. Open Pairing to show the new 15-minute QR.';
    });
  };

  const updatePrefs = async (patch: Partial<AppPreferences>) => {
    setPrefs(await preferences.update(patch));
  };

  const onCreatePreset = async () => {
    if (!presetTitle.trim()) {
      setError('Give the mix preset a title first.');
      return;
    }
    await run('preset', async () => {
      await runtime.createMixPreset({
        title: presetTitle,
        moodFilters: presetMoods,
        audioPauseSec: prefs.sleepPauseGapSec,
        shuffle: true,
      });
      setPresetTitle('');
      setPresetMoods([]);
      return 'Mix preset saved.';
    });
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <Text style={styles.brand}>{BRAND.displayName}</Text>
      <Text style={styles.title}>{STRINGS.navSettings}</Text>

      <SurfaceCard style={styles.card}>
        <Pressable
          style={styles.exportRow}
          onPress={() => setExportOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="Export / Backup"
        >
          <View style={styles.exportMeta}>
            <Text style={styles.cardTitle}>Export / Backup</Text>
            <Text style={styles.caption}>Backup, parcels, and storage controls</Text>
          </View>
          <ChevronRightIcon size={20} color={colors.textMuted} />
        </Pressable>
      </SurfaceCard>

      {BRAND.features.keepsakeV11 && (
        <SurfaceCard style={styles.card}>
          <Text style={styles.cardTitle}>Keepsake playback</Text>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Home style</Text>
            <View style={styles.segmented} accessibilityRole="tablist">
              {(
                [
                  ['classic', 'Classic'],
                  ['orb', 'Orb'],
                ] as const
              ).map(([value, label]) => {
                const active = prefs.homeStyle === value;
                return (
                  <Pressable
                    key={value}
                    style={[styles.segment, active && styles.segmentActive]}
                    onPress={() => void updatePrefs({ homeStyle: value })}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={`Home style ${label}`}
                  >
                    <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          {BRAND.features.sunlitRoseCreamTheme && (
            <View style={styles.row}>
              <Text style={styles.rowLabel}>Palette</Text>
              <Pressable
                onPress={() =>
                  void updatePrefs({
                    themeMode:
                      prefs.themeMode === 'sunlitRoseCream' ? 'darkGreen' : 'sunlitRoseCream',
                  })
                }
                accessibilityRole="switch"
                accessibilityState={{ checked: prefs.themeMode === 'sunlitRoseCream' }}
              >
                <Text style={styles.toggleValue}>
                  {prefs.themeMode === 'sunlitRoseCream' ? 'Sunlit Rose Cream' : 'Dark Green'}
                </Text>
              </Pressable>
            </View>
          )}
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Shake-to-Play</Text>
            <Pressable
              onPress={() => void updatePrefs({ shakeToPlayEnabled: !prefs.shakeToPlayEnabled })}
              accessibilityRole="switch"
              accessibilityState={{ checked: prefs.shakeToPlayEnabled }}
            >
              <Text style={styles.toggleValue}>{prefs.shakeToPlayEnabled ? 'On' : 'Off'}</Text>
            </Pressable>
          </View>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>App lock active (pauses shake)</Text>
            <Pressable
              onPress={() => void updatePrefs({ appLocked: !prefs.appLocked })}
              accessibilityRole="switch"
              accessibilityState={{ checked: prefs.appLocked }}
            >
              <Text style={styles.toggleValue}>{prefs.appLocked ? 'Locked' : 'Unlocked'}</Text>
            </Pressable>
          </View>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Gentle haptics</Text>
            <Pressable
              onPress={() => void updatePrefs({ hapticsEnabled: !prefs.hapticsEnabled })}
              accessibilityRole="switch"
              accessibilityState={{ checked: prefs.hapticsEnabled }}
            >
              <Text style={styles.toggleValue}>{prefs.hapticsEnabled ? 'On' : 'Off'}</Text>
            </Pressable>
          </View>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Bedside Dim</Text>
            <Pressable
              onPress={() => void updatePrefs({ bedsideDim: !prefs.bedsideDim })}
              accessibilityRole="switch"
              accessibilityState={{ checked: prefs.bedsideDim }}
            >
              <Text style={styles.toggleValue}>{prefs.bedsideDim ? 'On' : 'Off'}</Text>
            </Pressable>
          </View>
          <Text style={styles.caption}>
            Bedside Dim applies to the Sleep Audio Queue only. Shake-to-Play plays an unlocked
            favorite and is disabled while the app is backgrounded, app lock is active, or the
            Moments camera is open. Gentle haptics can be turned off here at any time.
          </Text>
        </SurfaceCard>
      )}

      <SurfaceCard style={styles.card}>
        <Text style={styles.cardTitle}>Pairing</Text>
        <View style={styles.row}>
          <Text style={styles.rowLabel}>You</Text>
          <Text style={styles.rowValue}>{snap.myName}</Text>
        </View>
        <View style={styles.row}>
          <Text style={styles.rowLabel}>Partner</Text>
          <Text style={styles.rowValue}>{snap.partnerName}</Text>
        </View>
        <View style={styles.row}>
          <Text style={styles.rowLabel}>Mode</Text>
          <Text style={styles.rowValue}>
            {snap.demoMode ? 'Solo Demo (offline)' : snap.verified ? 'Verified' : 'Not verified'}
          </Text>
        </View>
        {confirm === 'relink' ? (
          <>
            <Text style={styles.caption}>
              Revoke the current room and generate a new 15-minute QR code? Your partner will need
              to scan the new QR to reconnect. Your Vault clips stay intact.
            </Text>
            <View style={styles.buttonRow}>
              <Pressable
                style={[styles.button, styles.danger, styles.flex]}
                onPress={() => void onRelink()}
                disabled={busy}
              >
                <Text style={styles.buttonText}>Confirm Relink</Text>
              </Pressable>
              <Pressable
                style={[styles.button, styles.secondary, styles.flex]}
                onPress={() => setConfirm(null)}
                disabled={busy}
              >
                <Text style={styles.secondaryButtonText}>Cancel</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <Pressable
            style={[styles.button, styles.secondary]}
            onPress={() => setConfirm('relink')}
            disabled={busy || snap.demoMode}
          >
            <Text style={styles.secondaryButtonText}>Relink to a new phone</Text>
          </Pressable>
        )}
        <Text style={styles.caption}>
          Revokes the old room, keeps every clip in your Vault, and shows a fresh 15-minute QR.
        </Text>
      </SurfaceCard>

      <Modal
        visible={exportOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setExportOpen(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalSheet}>
            <ScrollView contentContainerStyle={styles.modalContent}>
              <View style={styles.modalHeader}>
                <Text style={styles.cardTitle}>Export / Backup</Text>
                <Pressable
                  style={[styles.button, styles.secondary, styles.modalClose]}
                  onPress={() => setExportOpen(false)}
                  accessibilityLabel="Close Export / Backup"
                >
                  <Text style={styles.secondaryButtonText}>Close</Text>
                </Pressable>
              </View>

              <Text style={styles.caption}>
                Storage used: {formatBytes(audioBytes)} of {formatBytes(warnBytes)} soft limit.
                Only your app-private audio clips are counted.
              </Text>

              <Text style={styles.sectionTitle}>Encrypted backup</Text>
              <Text style={styles.caption}>
                Your clips stay on your phones (no cloud storage of your clips). Export an .arshbak
                monthly so a lost or wiped phone never costs you your memories. Password must be at
                least 10 characters (AES-256-GCM + PBKDF2-HMAC-SHA256, 600,000 iterations).
              </Text>
              <TextInput
                style={styles.input}
                value={password}
                onChangeText={setPassword}
                placeholder="Backup password"
                placeholderTextColor={colors.textMuted}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
              />
              <Text style={styles.caption}>
                Save this password in your password manager — there is no reset.
              </Text>
              <View style={styles.buttonRow}>
                <Pressable
                  style={[styles.button, styles.flex]}
                  onPress={() => void onExport()}
                  disabled={busy}
                >
                  <Text style={styles.buttonText}>Export .arshbak</Text>
                </Pressable>
                <Pressable
                  style={[styles.button, styles.secondary, styles.flex]}
                  onPress={() => void onRestore()}
                  disabled={busy}
                >
                  <Text style={styles.secondaryButtonText}>Restore .arshbak</Text>
                </Pressable>
              </View>

              <Text style={styles.sectionTitle}>Encrypted parcel (ARSHK1)</Text>
              <Text style={styles.caption}>
                Move photos and videos between phones with a password of at least 10 characters.
              </Text>
              <TextInput
                style={styles.input}
                value={parcelPassphrase}
                onChangeText={setParcelPassphrase}
                placeholder="Parcel password (10+ characters)"
                placeholderTextColor={colors.textMuted}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
              />
              <View style={styles.buttonRow}>
                <Pressable
                  style={[styles.button, styles.flex]}
                  onPress={() => void onSealParcel()}
                  disabled={busy}
                >
                  <Text style={styles.buttonText}>Seal full vault</Text>
                </Pressable>
                <Pressable
                  style={[styles.button, styles.secondary, styles.flex]}
                  onPress={() => void onOpenParcel()}
                  disabled={busy}
                >
                  <Text style={styles.secondaryButtonText}>Open parcel</Text>
                </Pressable>
              </View>

              <Text style={styles.sectionTitle}>Storage maintenance</Text>
              {confirm === 'reclaim' ? (
                <>
                  <Text style={styles.caption}>
                    Reclaim audio files from clips older than 90 days? Clip metadata stays, and a
                    surviving partner’s phone can still provide audio.
                  </Text>
                  <View style={styles.buttonRow}>
                    <Pressable
                      style={[styles.button, styles.danger, styles.flex]}
                      onPress={() => void onConfirmReclaim()}
                    >
                      <Text style={styles.buttonText}>Confirm reclaim</Text>
                    </Pressable>
                    <Pressable
                      style={[styles.button, styles.secondary, styles.flex]}
                      onPress={() => setConfirm(null)}
                    >
                      <Text style={styles.secondaryButtonText}>Cancel</Text>
                    </Pressable>
                  </View>
                </>
              ) : (
                <Pressable
                  style={styles.button}
                  onPress={() => setConfirm('reclaim')}
                  disabled={busy}
                >
                  <Text style={styles.buttonText}>Reclaim audio older than 90 days (opt-in)</Text>
                </Pressable>
              )}

              {confirm === 'clear' ? (
                <>
                  <Text style={styles.caption}>
                    Clear all clips and local audio from this phone? Pairing stays active, but
                    unbacked clips may be gone unless your partner still has them.
                  </Text>
                  <View style={styles.buttonRow}>
                    <Pressable
                      style={[styles.button, styles.danger, styles.flex]}
                      onPress={() => void onConfirmClear()}
                    >
                      <Text style={styles.buttonText}>Confirm Clear Local Jar</Text>
                    </Pressable>
                    <Pressable
                      style={[styles.button, styles.secondary, styles.flex]}
                      onPress={() => setConfirm(null)}
                    >
                      <Text style={styles.secondaryButtonText}>Cancel</Text>
                    </Pressable>
                  </View>
                </>
              ) : (
                <Pressable
                  style={[styles.button, styles.secondary]}
                  onPress={() => setConfirm('clear')}
                  disabled={busy}
                >
                  <Text style={styles.secondaryButtonText}>Clear Local Jar (keeps pairing)</Text>
                </Pressable>
              )}

              <Text style={styles.caption}>
                Tip: If notifications arrive late on Samsung, Xiaomi, or OnePlus, set {BRAND.displayName}’s
                battery usage to Unrestricted.
              </Text>
              {busy && <ActivityIndicator color={colors.accent} style={styles.spinner} />}
              {error ? <Text style={styles.error}>{error}</Text> : null}
              {status ? <Text style={styles.status}>{status}</Text> : null}
            </ScrollView>
          </View>
        </View>
      </Modal>

      <SurfaceCard style={styles.card}>
        <Pressable
          style={styles.row}
          onPress={() => setAdvancedOpen((prev) => !prev)}
          accessibilityRole="button"
          accessibilityState={{ expanded: advancedOpen }}
          accessibilityLabel="Advanced settings"
        >
          <Text style={styles.cardTitle}>Advanced</Text>
          <Text style={styles.rowValue}>{advancedOpen ? 'Hide' : 'Show'}</Text>
        </Pressable>

        {advancedOpen && (
          <>
            {BRAND.features.keepsakeV11 && (
              <>
                <Text style={styles.subTitle}>Mix presets</Text>
                <TextInput
                  style={styles.input}
                  value={presetTitle}
                  onChangeText={setPresetTitle}
                  placeholder="Preset title (e.g. Cozy Night)"
                  placeholderTextColor={colors.textMuted}
                  maxLength={64}
                />
                <View style={styles.chipRow}>
                  {MOOD_TAGS.map((mood) => {
                    const selected = presetMoods.includes(mood);
                    return (
                      <Pressable
                        key={mood}
                        style={[styles.chip, selected && styles.chipActive]}
                        onPress={() =>
                          setPresetMoods((prev) =>
                            prev.includes(mood) ? prev.filter((m) => m !== mood) : [...prev, mood]
                          )
                        }
                      >
                        <Text style={[styles.chipText, selected && styles.chipTextActive]}>
                          {mood.replace('_', ' ')}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Pressable
                  style={[styles.button, styles.secondary]}
                  onPress={() => void onCreatePreset()}
                >
                  <Text style={styles.secondaryButtonText}>Save mix preset</Text>
                </Pressable>
                {presets.map((preset) => (
                  <View key={preset.id} style={styles.presetRow}>
                    <View style={styles.presetMeta}>
                      <Text style={styles.rowValue}>{preset.title}</Text>
                      <Text style={styles.caption}>
                        Pause {preset.audio_pause_sec}s · {preset.mood_filter_csv || 'All moods'}
                        {preset.favorites_only === 1 ? ' · Favorites' : ''}
                      </Text>
                    </View>
                    <Pressable
                      onPress={() =>
                        void run('preset-delete', async () => {
                          await runtime.deleteMixPreset(preset.id);
                          return 'Mix preset deleted.';
                        })
                      }
                    >
                      <Text style={styles.deleteAction}>Delete</Text>
                    </Pressable>
                  </View>
                ))}
              </>
            )}

            <Text style={styles.subTitle}>Diagnostics</Text>
            <Text style={styles.caption}>
              Deletion ledger: {tombstones.count.toLocaleString()} entries
              {tombstones.warn20k
                ? tombstones.ledger50k
                  ? ' (will split into a compacted ledger on next backup export).'
                  : ' (~1 MB SQLite, informational only).'
                : ' (healthy).'}
            </Text>
          </>
        )}
      </SurfaceCard>

      {busy && <ActivityIndicator color={colors.accent} style={styles.spinner} />}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {status ? <Text style={styles.status}>{status}</Text> : null}

      <Pressable
        style={styles.refresh}
        onPress={() => void Linking.openURL(BRAND.privacyPolicyUrl)}
      >
        <Text style={styles.refreshText}>Privacy Policy</Text>
      </Pressable>
      <Pressable style={styles.refresh} onPress={() => void reload()}>
        <Text style={styles.refreshText}>Refresh storage</Text>
      </Pressable>
    </ScrollView>
  );
}

const makeStyles = (colors: Palette, headingFont?: string, bodyFont?: string) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    content: { paddingHorizontal: 22, paddingTop: 34, paddingBottom: 44 },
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
      marginBottom: 18,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    card: {
      backgroundColor: colors.surface,
      borderRadius: radii.card,
      padding: 18,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 16,
      gap: 10,
    },
    cardTitle: {
      color: colors.textPrimary,
      fontSize: 16,
      fontWeight: '600',
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    subTitle: { color: colors.textPrimary, fontSize: 14, fontWeight: '700', marginTop: 6 },
    caption: { color: colors.textSecondary, fontSize: 13, lineHeight: 19, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
    rowLabel: { color: colors.textSecondary, fontSize: 14, flexShrink: 1, ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    rowValue: { color: colors.textPrimary, fontSize: 14, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    toggleValue: { color: colors.accent, fontSize: 14, fontWeight: '700', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    input: {
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: radii.input,
      color: colors.textPrimary,
      backgroundColor: colors.surfaceRaised,
      paddingHorizontal: 12,
      paddingVertical: 10,
    },
    chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    chip: {
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceRaised,
      paddingHorizontal: 10,
      paddingVertical: 6,
    },
    chipActive: { backgroundColor: colors.accent, borderColor: colors.accent },
    chipText: { color: colors.textSecondary, fontSize: 12, fontWeight: '600' },
    chipTextActive: { color: colors.onAccent },
    presetRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingTop: 4,
    },
    presetMeta: { flex: 1, gap: 2 },
    deleteAction: { color: colors.danger, fontSize: 13, fontWeight: '600' },
    button: {
      backgroundColor: colors.accent,
      borderRadius: radii.button,
      paddingVertical: 12,
      paddingHorizontal: 14,
      alignItems: 'center',
    },
    secondary: {
      backgroundColor: colors.surfaceRaised,
      borderWidth: 1,
      borderColor: colors.border,
    },
    danger: { backgroundColor: colors.danger },
    buttonRow: { flexDirection: 'row', gap: 10 },
    flex: { flex: 1 },
    buttonText: {
      color: colors.onAccent,
      fontSize: 14,
      fontWeight: '700',
      textAlign: 'center',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    secondaryButtonText: {
      color: colors.textPrimary,
      fontSize: 14,
      fontWeight: '600',
      textAlign: 'center',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    spinner: { marginVertical: 8 },
    error: { color: colors.danger, fontSize: 13, marginBottom: 10 },
    status: { color: colors.presenceOnline, fontSize: 13, marginBottom: 10 },
    refresh: { alignSelf: 'center', paddingVertical: 10, paddingHorizontal: 16 },
    refreshText: { color: colors.accent, fontSize: 14, fontWeight: '600', ...(bodyFont ? { fontFamily: bodyFont } : {}) },
    exportRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    exportMeta: { flex: 1, gap: 4 },
    sectionTitle: {
      color: colors.textPrimary,
      fontSize: 14,
      fontWeight: '700',
      marginTop: 8,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    modalOverlay: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.45)',
      justifyContent: 'flex-end',
    },
    modalSheet: {
      backgroundColor: colors.bg,
      borderTopLeftRadius: radii.card,
      borderTopRightRadius: radii.card,
      maxHeight: '90%',
      borderTopWidth: 1,
      borderColor: colors.border,
    },
    modalContent: { padding: 20, gap: 10, paddingBottom: 36 },
    modalHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    modalClose: { paddingVertical: 8, paddingHorizontal: 14 },
    segmented: {
      flexDirection: 'row',
      backgroundColor: colors.surfaceRaised,
      borderRadius: radii.pill,
      padding: 3,
      gap: 3,
      borderWidth: 1,
      borderColor: colors.border,
    },
    segment: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: radii.pill,
    },
    segmentActive: { backgroundColor: colors.accent },
    segmentText: {
      color: colors.textSecondary,
      fontSize: 12,
      fontWeight: '600',
      ...(bodyFont ? { fontFamily: bodyFont } : {}),
    },
    segmentTextActive: { color: colors.onAccent },
  });
