// All public-facing brand strings and asset paths live here (spec §12).
// Renaming the product must only require editing this file + assets/i18n.
export const BRAND = {
  displayName: 'Sada',
  slug: 'arsh',
  // Frozen for Play uploads. Never derive from displayName; renames must not
  // change the Android package, deep-link scheme, or backup compatibility.
  applicationId: 'com.sathvik.voicejar',
  deepLinkScheme: 'arsh',
  iconPath: './assets/icon.png',
  splashPath: './assets/splash-icon.png',
  splashBg: '#FFF8F5',
  adaptiveIcon: {
    foregroundImage: './assets/android-icon-foreground.png',
    backgroundImage: './assets/android-icon-background.png',
    monochromeImage: './assets/android-icon-monochrome.png',
    backgroundColor: '#FFF8F5',
  },
  privacyPolicyUrl: 'https://sathvikboina.github.io/arsh-privacy/',
  supportEmail: 'sathvihelper@gmail.com',
  // Phase 2 (V1.1) ships behind explicit flags so any feature can be killed
  // from this one file. Sunlit Rose Cream is the default when enabled; the
  // dark-green palette remains available via Settings.
  features: {
    keepsakeV11: true,
    sunlitRoseCreamTheme: true,
    customFonts: true,
    // V1.2 (gated on device QA): Moments vault for imported/captured media and
    // explicit encrypted .arsh parcel exchange. Imported media never auto-syncs;
    // camera-captured Moments require photoInstants below.
    mediaVault: true,
    // Phase 3.1 (off by default; enable for QA builds after device gates pass):
    // in-app camera capture (tap photo / hold short video) + explicit P2P
    // Moments. Separate from .arshbak and audio manifest sync; Moments remain
    // in both vaults.
    photoInstants: false,
  },
  copy: {
    cameraPermission:
      'Sada uses the camera and microphone to capture and send private photos and videos to your partner.',
  },
} as const;
