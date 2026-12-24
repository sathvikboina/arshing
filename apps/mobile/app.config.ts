import type { ExpoConfig } from 'expo/config';
import { BRAND } from './src/branding/brand.config.ts';

// Branding is consumed exclusively from src/branding/brand.config.ts so a
// rename never touches SQLite, Keystore keys, arsh:// links or .arshbak files.
const config: ExpoConfig = {
  name: BRAND.displayName,
  slug: BRAND.slug,
  version: '0.1.0',
  orientation: 'portrait',
  userInterfaceStyle: 'dark',
  scheme: [BRAND.deepLinkScheme], // Permanent legacy deep-link scheme
  icon: BRAND.iconPath,
  primaryColor: '#C43D60',
  android: {
    // Frozen permanent developer-owned applicationId for Play uploads.
    // Never derive it from displayName/branding (brand renames must be safe).
    package: BRAND.applicationId,
    allowBackup: false, // Blocks Google Drive auto-backup
    adaptiveIcon: {
      backgroundColor: BRAND.adaptiveIcon.backgroundColor,
      foregroundImage: BRAND.adaptiveIcon.foregroundImage,
      backgroundImage: BRAND.adaptiveIcon.backgroundImage,
      monochromeImage: BRAND.adaptiveIcon.monochromeImage,
    },
    permissions: ['RECORD_AUDIO', 'CAMERA', 'INTERNET'],
    intentFilters: [
      {
        action: 'VIEW',
        data: [{ scheme: 'arsh', host: 'pair' }],
        category: ['BROWSABLE', 'DEFAULT'],
      },
    ],
  },
  plugins: [
    // Release ships arm64-v8a only; see plugins/withArm64Only.js.
    './plugins/withArm64Only',
    [
      'expo-splash-screen',
      {
        image: BRAND.splashPath,
        imageWidth: 200,
        resizeMode: 'contain',
        backgroundColor: BRAND.splashBg,
      },
    ],
    'expo-secure-store',
    // sqlite-vec's prebuilt vec.so is 4 KB-aligned and unused by Arsh; keep it
    // out of the AAB so every packaged .so passes the 16 KB ELF gate (Test AN).
    ['expo-sqlite', { withSQLiteVecExtension: false }],
    'expo-audio',
    // Moments: camera capture plus muted/unmuted short video. The explicit
    // RECORD_AUDIO declaration above is shared with voice Kisses.
    [
      'expo-camera',
      { cameraPermission: BRAND.copy.cameraPermission, recordAudioAndroid: true },
    ],
  ],
  extra: {
    privacyPolicyUrl: BRAND.privacyPolicyUrl,
    supportEmail: BRAND.supportEmail,
  },
};

export default config;
