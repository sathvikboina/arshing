// All public-facing brand strings and asset paths live here (spec §12).
// Renaming the product must only require editing this file + assets/i18n.
export const BRAND = {
  displayName: 'Arsh',
  slug: 'arsh',
  // Frozen for Play uploads. Never derive from displayName; renames must not
  // change the Android package, deep-link scheme, or backup compatibility.
  applicationId: 'com.sathvik.voicejar',
  deepLinkScheme: 'arsh',
  iconPath: './assets/icon.png',
  splashPath: './assets/splash-icon.png',
  splashBg: '#0F1115',
  adaptiveIcon: {
    foregroundImage: './assets/android-icon-foreground.png',
    backgroundImage: './assets/android-icon-background.png',
    monochromeImage: './assets/android-icon-monochrome.png',
    backgroundColor: '#0F1115',
  },
  privacyPolicyUrl: 'https://sathvikboina.github.io/arsh-privacy/',
  supportEmail: 'sathvihelper@gmail.com',
  copy: {
    cameraPermission: 'Camera access is used only to scan your partner pairing QR code.',
  },
} as const;
