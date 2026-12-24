// The React Native Gradle plugin's included build applies the Foojay toolchain
// resolver from the Gradle Plugin Portal. CI already pins JDK 17 and local
// builds use an installed JDK, so that portal lookup is unnecessary and makes
// every release gate depend on plugins.gradle.org being reachable.
const fs = require('node:fs');
const path = require('node:path');

const settingsPath = path.join(
  __dirname,
  '..',
  'node_modules',
  '@react-native',
  'gradle-plugin',
  'settings.gradle.kts'
);

if (!fs.existsSync(settingsPath)) return;

const original = fs.readFileSync(settingsPath, 'utf8');
// Re-running postinstall after a successful patch must be a no-op. Without
// this guard the marker comment itself (which names the removed plugin)
// triggers the failure check below.
if (original.includes('foojay-resolver-convention removed by')) return;
const patched = original.replace(
  /^plugins \{ id\("org\.gradle\.toolchains\.foojay-resolver-convention"\)\.version\("[^"]+"\) \}\r?\n/m,
  '// foojay-resolver-convention removed by scripts/patch-react-native-gradle-plugin.js\n'
);

if (patched === original && original.includes('foojay-resolver-convention')) {
  throw new Error('Could not remove foojay-resolver-convention from React Native Gradle plugin settings');
}
if (patched !== original) {
  fs.writeFileSync(settingsPath, patched);
  console.log('Patched React Native Gradle plugin settings: removed foojay resolver');
}
