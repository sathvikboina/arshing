// Phase 1 frozen identity + solo-demo gate checks.
import { BRAND } from '../src/branding/brand.config';
import { isSoloDemoEnabled } from '../src/config';
import { enterSoloDemoMode } from '../src/services/pairing';
import { openDatabaseAsync } from '../__mocks__/expo-sqlite';
import { createArshDbApi } from '../src/storage/db';
import appConfig from '../app.config';

describe('frozen production branding', () => {
  test('locks applicationId, deep-link scheme, support email and privacy URL', () => {
    expect(BRAND.applicationId).toBe('com.sathvik.voicejar');
    expect(BRAND.deepLinkScheme).toBe('arsh');
    expect(BRAND.supportEmail).toBe('sathvihelper@gmail.com');
    expect(BRAND.privacyPolicyUrl).toBe('https://sathvikboina.github.io/arsh-privacy/');
  });

  test('Expo config consumes frozen branding and keeps hardening flags', () => {
    expect(appConfig.scheme).toContain('arsh');
    expect(appConfig.android?.package).toBe('com.sathvik.voicejar');
    expect(appConfig.android?.allowBackup).toBe(false);
    expect(appConfig.extra?.supportEmail).toBe(BRAND.supportEmail);
    expect(appConfig.extra?.privacyPolicyUrl).toBe(BRAND.privacyPolicyUrl);
    const sqlitePlugin = (appConfig.plugins ?? []).find(
      (p) => Array.isArray(p) && p[0] === 'expo-sqlite'
    ) as [string, { withSQLiteVecExtension?: boolean }] | undefined;
    expect(sqlitePlugin?.[1].withSQLiteVecExtension).toBe(false);
  });
});

describe('Solo Demo Mode production gate', () => {
  const originalFlag = process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO;
    else process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO = originalFlag;
  });

  test('is disabled by default and cannot be entered without the build flag', async () => {
    delete process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO;
    expect(isSoloDemoEnabled()).toBe(false);
    const raw = await openDatabaseAsync(':memory:');
    const api = await createArshDbApi(raw as never);
    await expect(enterSoloDemoMode('Me', api)).rejects.toThrow('SOLO_DEMO_DISABLED');
    expect(await api.getCoupleProfile()).toBeNull();
  });

  test('only accepts the exact truthy build flag', () => {
    process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO = '1';
    expect(isSoloDemoEnabled()).toBe(false);
    process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO = 'true';
    expect(isSoloDemoEnabled()).toBe(true);
  });
});
