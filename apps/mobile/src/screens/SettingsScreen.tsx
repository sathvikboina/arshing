// Screen 4: Settings — storage meter, opt-in 90-day audio reclaim, Clear Local
// Jar (keeps pairing), encrypted .arshbak backup/restore, phone-change Relink,
// tombstone diagnostics, and privacy policy.
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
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
import { BRAND } from '../branding/brand.config';
import { STRINGS } from '../i18n/en';
import { runtime } from '../services/runtime';
import { SurfaceCard } from '../components/SurfaceCard';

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
        return 'That file is not a valid Arsh backup.';
      case 'MISSING_REQUIRED_ENTRY':
        return 'Backup is missing required metadata entries.';
      case 'TOO_MANY_ENTRIES':
        return 'Backup contains too many audio entries.';
    }
  }
  return err instanceof Error ? err.message : 'Backup operation failed.';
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
  const [confirm, setConfirm] = useState<'reclaim' | 'clear' | 'relink' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => runtime.subscribe(setSnap), []);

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

  const ratio = warnBytes > 0 ? Math.min(1, audioBytes / warnBytes) : 0;

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <Text style={styles.brand}>{BRAND.displayName}</Text>
      <Text style={styles.title}>{STRINGS.navSettings}</Text>

      <SurfaceCard style={styles.card}>
        <Text style={styles.cardTitle}>Audio storage</Text>
        <Text style={styles.meterValue}>
          {formatBytes(audioBytes)}{' '}
          <Text style={styles.meterMuted}>of {formatBytes(warnBytes)} soft limit</Text>
        </Text>
        <View style={styles.meterTrack}>
          <View
            style={[
              styles.meterFill,
              { width: `${Math.round(ratio * 100)}%` },
              ratio > 0.9 && styles.meterFillHigh,
            ]}
          />
        </View>
        <Text style={styles.caption}>
          Only your app-private audio clips are counted. Clips stay on this phone until you delete
          them or opt in to reclaiming older audio.
        </Text>
      </SurfaceCard>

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
                <Text style={styles.buttonText}>Cancel</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <Pressable
            style={[styles.button, styles.secondary]}
            onPress={() => setConfirm('relink')}
            disabled={busy || snap.demoMode}
          >
            <Text style={styles.buttonText}>Relink to a new phone</Text>
          </Pressable>
        )}
        <Text style={styles.caption}>
          Revokes the old room, keeps every clip in your Vault, and shows a fresh 15-minute QR.
        </Text>
      </SurfaceCard>

      <SurfaceCard style={styles.card}>
        <Text style={styles.cardTitle}>Encrypted backup</Text>
        <Text style={styles.caption}>
          Password must be at least 10 characters. Backups are encrypted with AES-256-GCM and
          PBKDF2-HMAC-SHA256 (600,000 iterations).
        </Text>
        <TextInput
          style={styles.input}
          value={password}
          onChangeText={setPassword}
          placeholder="Backup password"
          placeholderTextColor="#7a7f8a"
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
        />
        <View style={styles.buttonRow}>
          <Pressable style={[styles.button, styles.flex]} onPress={() => void onExport()} disabled={busy}>
            <Text style={styles.buttonText}>Export .arshbak</Text>
          </Pressable>
          <Pressable
            style={[styles.button, styles.secondary, styles.flex]}
            onPress={() => void onRestore()}
            disabled={busy}
          >
            <Text style={styles.buttonText}>Restore .arshbak</Text>
          </Pressable>
        </View>
      </SurfaceCard>

      <SurfaceCard style={styles.card}>
        <Text style={styles.cardTitle}>Storage maintenance</Text>
        {confirm === 'reclaim' ? (
          <>
            <Text style={styles.caption}>
              Reclaim audio files from clips older than 90 days? Clip metadata stays, and a
              surviving partner’s phone can still provide audio.
            </Text>
            <View style={styles.buttonRow}>
              <Pressable style={[styles.button, styles.danger, styles.flex]} onPress={() => void onConfirmReclaim()}>
                <Text style={styles.buttonText}>Confirm reclaim</Text>
              </Pressable>
              <Pressable style={[styles.button, styles.secondary, styles.flex]} onPress={() => setConfirm(null)}>
                <Text style={styles.buttonText}>Cancel</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <Pressable style={styles.button} onPress={() => setConfirm('reclaim')} disabled={busy}>
            <Text style={styles.buttonText}>Reclaim audio older than 90 days (opt-in)</Text>
          </Pressable>
        )}

        {confirm === 'clear' ? (
          <>
            <Text style={styles.caption}>
              Clear all clips and local audio from this phone? Pairing stays active, but unbacked
              clips may be gone unless your partner still has them.
            </Text>
            <View style={styles.buttonRow}>
              <Pressable style={[styles.button, styles.danger, styles.flex]} onPress={() => void onConfirmClear()}>
                <Text style={styles.buttonText}>Confirm Clear Local Jar</Text>
              </Pressable>
              <Pressable style={[styles.button, styles.secondary, styles.flex]} onPress={() => setConfirm(null)}>
                <Text style={styles.buttonText}>Cancel</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <Pressable
            style={[styles.button, styles.secondary]}
            onPress={() => setConfirm('clear')}
            disabled={busy}
          >
            <Text style={styles.buttonText}>Clear Local Jar (keeps pairing)</Text>
          </Pressable>
        )}
      </SurfaceCard>

      {busy && <ActivityIndicator color="#C89D72" style={styles.spinner} />}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {status ? <Text style={styles.status}>{status}</Text> : null}

      {tombstones.warn20k && (
        <View style={styles.notice}>
          <Text style={styles.noticeText}>
            Deletion ledger has {tombstones.count.toLocaleString()} entries
            {tombstones.ledger50k
              ? ' and will be split into a compacted ledger in the next backup export.'
              : ' (~1 MB SQLite). This is informational only.'}
          </Text>
        </View>
      )}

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

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#101513' },
  content: { paddingHorizontal: 22, paddingTop: 34, paddingBottom: 44 },
  brand: { color: '#C89D72', fontSize: 13, letterSpacing: 2, textTransform: 'uppercase' },
  title: { color: '#F2F0E8', fontSize: 26, fontWeight: '600', marginTop: 4, marginBottom: 18 },
  card: {
    backgroundColor: '#19201C',
    borderRadius: 18,
    padding: 18,
    borderWidth: 1,
    borderColor: '#303A34',
    marginBottom: 16,
    gap: 10,
  },
  cardTitle: { color: '#F2F0E8', fontSize: 16, fontWeight: '600' },
  meterValue: { color: '#F2F0E8', fontSize: 20, fontWeight: '700' },
  meterMuted: { color: '#AAB4AA', fontSize: 12, fontWeight: '400' },
  meterTrack: { height: 10, borderRadius: 999, backgroundColor: '#2B342F', overflow: 'hidden' },
  meterFill: { height: '100%', backgroundColor: '#C89D72' },
  meterFillHigh: { backgroundColor: '#E29A8F' },
  caption: { color: '#AAB4AA', fontSize: 13, lineHeight: 19 },
  row: { flexDirection: 'row', justifyContent: 'space-between' },
  rowLabel: { color: '#AAB4AA', fontSize: 14 },
  rowValue: { color: '#F2F0E8', fontSize: 14, fontWeight: '600' },
  input: {
    borderColor: '#2B342F',
    borderWidth: 1,
    borderRadius: 10,
    color: '#F2F0E8',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  button: {
    backgroundColor: '#C89D72',
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  secondary: { backgroundColor: '#303A34' },
  danger: { backgroundColor: '#7a2e2e' },
  buttonRow: { flexDirection: 'row', gap: 10 },
  flex: { flex: 1 },
  buttonText: { color: '#F2F0E8', fontSize: 14, fontWeight: '600', textAlign: 'center' },
  spinner: { marginVertical: 8 },
  error: { color: '#ff9b9b', fontSize: 13, marginBottom: 10 },
  status: { color: '#9fd8a8', fontSize: 13, marginBottom: 10 },
  notice: { backgroundColor: '#2b241a', borderRadius: 12, padding: 12, marginBottom: 14 },
  noticeText: { color: '#E8CDAE', fontSize: 13, lineHeight: 18 },
  refresh: { alignSelf: 'center', paddingVertical: 10, paddingHorizontal: 16 },
  refreshText: { color: '#C89D72', fontSize: 14, fontWeight: '600' },
});
