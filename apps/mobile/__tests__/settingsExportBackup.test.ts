// Follow-up pass: Settings exposes one compact Export / Backup row that opens
// the existing .arshbak backup/restore, ARSHK1 parcel export/import, and
// reclaim/clear controls inside a modal sheet.
import * as fs from 'node:fs';
import * as path from 'node:path';

const settingsSource = fs.readFileSync(
  path.resolve(__dirname, '../src/screens/SettingsScreen.tsx'),
  'utf8'
);

describe('Settings compact Export / Backup row and modal', () => {
  test('main Settings has one compact row that opens the modal', () => {
    expect(settingsSource).toContain('accessibilityLabel="Export / Backup"');
    expect(settingsSource).toContain('onPress={() => setExportOpen(true)}');
    expect(settingsSource).toContain('<Modal');
    expect(settingsSource).toContain('visible={exportOpen}');
    expect(settingsSource).toContain('onRequestClose={() => setExportOpen(false)}');
  });

  test('modal retains backup/restore, parcel export/import, and reclaim/clear controls', () => {
    for (const label of [
      'Export .arshbak',
      'Restore .arshbak',
      'Seal full vault',
      'Open parcel',
      'Reclaim audio older than 90 days (opt-in)',
      'Clear Local Jar (keeps pairing)',
      'Parcel password (10+ characters)',
      'Backup password',
    ]) {
      expect(settingsSource).toContain(label);
    }
    expect(settingsSource).toContain('Encrypted parcel (ARSHK1)');
    expect(settingsSource).toContain("runtime.exportMediaParcel('FULL_VAULT', parcelPassphrase)");
    expect(settingsSource).toContain('runtime.importMediaParcel(bytes, parcelPassphrase)');
    expect(settingsSource).toContain('runtime.exportBackup(password)');
    expect(settingsSource).toContain('runtime.restoreBackup(bytes, password)');
    expect(settingsSource).toContain('runtime.reclaimOldClips(90)');
    expect(settingsSource).toContain('runtime.clearLocalJar()');
  });

  test('old standalone storage/backup/maintenance cards and reminder copy are gone', () => {
    expect(settingsSource).not.toContain('cardTitle}>Audio storage');
    expect(settingsSource).not.toContain('cardTitle}>Encrypted backup');
    expect(settingsSource).not.toContain('cardTitle}>Storage maintenance');
    expect(settingsSource).not.toMatch(/backup reminder/i);
    expect(settingsSource).not.toContain('removeFromMyVault');
  });
});
