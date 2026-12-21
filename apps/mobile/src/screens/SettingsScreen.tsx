// Screen 4: Settings (V1 stub) — audio-file storage meter + tombstone
// diagnostics. Backup/restore, reclaim and relink controls arrive in Phase 3.
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { BRAND } from '../branding/brand.config';
import { STRINGS } from '../i18n/en';
import { runtime } from '../services/runtime';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function SettingsScreen() {
  const [snap, setSnap] = useState(() => runtime.getSnapshot());
  const [audioBytes, setAudioBytes] = useState(0);
  const [warnBytes, setWarnBytes] = useState(262_144_000);
  const [tombstones, setTombstones] = useState<{
    count: number;
    warn20k: boolean;
    ledger50k: boolean;
  }>({
    count: 0,
    warn20k: false,
    ledger50k: false,
  });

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

  const ratio = warnBytes > 0 ? Math.min(1, audioBytes / warnBytes) : 0;

  return (
    <View style={styles.root}>
      <Text style={styles.brand}>{BRAND.displayName}</Text>
      <Text style={styles.title}>{STRINGS.navSettings}</Text>

      <View style={styles.card}>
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
          them.
        </Text>
      </View>

      <View style={styles.card}>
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
      </View>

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

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Coming in Phase 3</Text>
        <Text style={styles.caption}>
          Encrypted .arshbak backup and journal-first restore, opt-in 90-day audio reclaim, Clear
          Local Jar, and phone-change Relink are intentionally not enabled in this prototype build.
        </Text>
      </View>

      <Pressable style={styles.refresh} onPress={() => void reload()}>
        <Text style={styles.refreshText}>Refresh storage</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, paddingHorizontal: 20, paddingTop: 48 },
  brand: {
    color: '#f2b880',
    fontSize: 13,
    letterSpacing: 2,
    textTransform: 'uppercase',
  },
  title: { color: '#f5f1ea', fontSize: 26, fontWeight: '600', marginTop: 4, marginBottom: 18 },
  card: {
    backgroundColor: '#151922',
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: '#222835',
    marginBottom: 14,
    gap: 10,
  },
  cardTitle: { color: '#f5f1ea', fontSize: 16, fontWeight: '600' },
  meterValue: { color: '#f5f1ea', fontSize: 20, fontWeight: '700' },
  meterMuted: { color: '#a8adb8', fontSize: 12, fontWeight: '400' },
  meterTrack: {
    height: 10,
    borderRadius: 999,
    backgroundColor: '#2a2f3a',
    overflow: 'hidden',
  },
  meterFill: { height: '100%', backgroundColor: '#f2b880' },
  meterFillHigh: { backgroundColor: '#ff8a8a' },
  caption: { color: '#a8adb8', fontSize: 13, lineHeight: 19 },
  row: { flexDirection: 'row', justifyContent: 'space-between' },
  rowLabel: { color: '#a8adb8', fontSize: 14 },
  rowValue: { color: '#f5f1ea', fontSize: 14, fontWeight: '600' },
  notice: {
    backgroundColor: '#2b241a',
    borderRadius: 12,
    padding: 12,
    marginBottom: 14,
  },
  noticeText: { color: '#f5d7b8', fontSize: 13, lineHeight: 18 },
  refresh: {
    alignSelf: 'center',
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  refreshText: { color: '#f2b880', fontSize: 14, fontWeight: '600' },
});
