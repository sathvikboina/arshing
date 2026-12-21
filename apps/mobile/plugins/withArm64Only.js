// Local Expo config plugin: restrict packaged native ABIs to 64-bit ARM.
// Prebuilt x86/32-bit libraries (Fresco, Hermes, WebRTC, React Native) still
// contain 4 KB LOAD segments, and emulator ABIs are not needed for Play.
// Keeping every packaged .so 16 KB-aligned makes the release gate unambiguous.
const { withGradleProperties } = require('expo/config-plugins');

module.exports = function withArm64Only(config) {
  return withGradleProperties(config, (cfg) => {
    const key = 'reactNativeArchitectures';
    const value = 'arm64-v8a';
    const existing = cfg.modResults.find(
      (item) => item.type === 'property' && item.key === key
    );
    if (existing && existing.type === 'property') {
      existing.value = value;
    } else {
      cfg.modResults.push({ type: 'property', key, value });
    }
    return cfg;
  });
};
