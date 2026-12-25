# Where Everything Is — Arsh Codebase Map

> **Last refreshed:** 2026-12-25 (working tree on `main` at `b1f7cf6` + this doc).
> **Purpose:** one place to look up where every screen, service, asset, config value, secret, test, build step, and doc lives — and exactly which file to edit when you want to change something by hand.
> **Canonical project:** `arsh-monorepo/` — all paths below are relative to the repo root unless they start with `../` (sibling of the repo).

---

## 0. Quick answers

### Where is the logo / app icon?

The visible Arsh logo lives in **`apps/mobile/assets/`** and is wired to Android through **`apps/mobile/src/branding/brand.config.ts`** → **`apps/mobile/app.config.ts`**.

| Asset | Dimensions | Used for | Notes |
| --- | --- | --- | --- |
| `apps/mobile/assets/icon.png` | 1024 × 1024 (RGBA) | App icon (`BRAND.iconPath`) | Custom Raspberry Rose heart-with-voicewave mark on `#FFF8F5`. |
| `apps/mobile/assets/android-icon-foreground.png` | 1024 × 1024 (RGBA) | Android adaptive icon foreground (`BRAND.adaptiveIcon.foregroundImage`) | Centered inside the 66% safe zone (`bbox 279,333–745,755`). |
| `apps/mobile/assets/android-icon-background.png` | 1024 × 1024 (RGBA) | Android adaptive icon background (`BRAND.adaptiveIcon.backgroundImage`) | Paired with `backgroundColor: '#FFF8F5'`. |
| `apps/mobile/assets/android-icon-monochrome.png` | 1024 × 1024 (RGBA) | Android themed/monochrome icon (`BRAND.adaptiveIcon.monochromeImage`) | Used on Android 13+ themed icons (inside 66% safe zone). |
| `apps/mobile/assets/splash-icon.png` | 1024 × 1024 (RGBA) | Splash logo (`BRAND.splashPath`) | Rendered at `imageWidth: 200`, `resizeMode: 'contain'`, bg `#FFF8F5`. |
| `apps/mobile/assets/favicon.png` | 48 × 48 | Legacy Expo web favicon | Not referenced by the current `app.config.ts`; safe to ignore for Android. |

- **Path definitions:** `apps/mobile/src/branding/brand.config.ts` (`iconPath`, `splashPath`, `adaptiveIcon`, `splashBg`).
- **Expo wiring:** `apps/mobile/app.config.ts` (`icon`, `primaryColor: '#C43D60'`, `android.adaptiveIcon`, `expo-splash-screen` plugin, `expo-camera`, permissions, scheme).
- **Generated Android copies:** 25 `.webp` files in `apps/mobile/android/app/src/main/res/mipmap-*/ic_launcher*.webp` (5 densities × 5 files) plus 5 `drawable-*/splashscreen_logo.png` files (30 total). `apps/mobile/android/` is gitignored; regenerate via `npx expo prebuild --platform android --clean` when changing `assets/` + `brand.config.ts`.
- **In-app logo mark:** `src/components/Icons.tsx` renders `ArshMark` (heart-with-voicewave SVG) in `App.tsx` (loading), `PairingScreen.tsx`, `HomeScreen.tsx`, `OrbHome.tsx`, and `VaultScreen.tsx` empty states alongside `BRAND.displayName` (`"Sada"`).
- **Reference logo (do not copy identity):** the archived prototype's launcher/icons are in `../archive/arsh-reference/app/src/main/res/` (`mipmap-*`, `drawable/ic_launcher_foreground.xml`, `ic_launcher_background.xml`). Read-only reference only; never reintroduce its app id or scheme.

### "I want to change X by hand" — fastest lookup

| I want to change… | Edit this file / symbol |
| --- | --- |
| App display name / visible brand text | `apps/mobile/src/branding/brand.config.ts` → `BRAND.displayName` (and user copy in `src/i18n/en.ts` + literals in `src/screens/*.tsx`) |
| Logo / launcher icon / splash image | `apps/mobile/assets/*` + paths in `brand.config.ts`; then `npx expo prebuild --platform android --clean` |
| Splash background / adaptive background color | `brand.config.ts` → `splashBg`, `adaptiveIcon.backgroundColor` |
| Frozen application id (⚠ do not change for Play) | `brand.config.ts` → `applicationId` (`com.sathvik.voicejar`) |
| Deep-link scheme / `arsh://pair` | `brand.config.ts` → `deepLinkScheme`; `app.config.ts` → `scheme` + `android.intentFilters` (host is hardcoded `pair` there) |
| Android permissions | `app.config.ts` → `android.permissions` (`RECORD_AUDIO`, `CAMERA`, `INTERNET`) and plugin options (`expo-camera` `recordAudioAndroid`) |
| Version shown to Play / package.json | `apps/mobile/app.config.ts` → `version`; `apps/mobile/package.json` |
| Feature kill switches | `apps/mobile/src/branding/brand.config.ts` → `BRAND.features` (`keepsakeV11`, `sunlitRoseCreamTheme`, `customFonts`, `mediaVault`, `photoInstants`) |
| Theme colors (rose cream / dark green / bedside dim) | `apps/mobile/src/theme/tokens.ts` → `darkGreenPalette`, `sunlitRoseCreamPalette`, `bedsideDimPalette` |
| Default theme / persisted prefs | `apps/mobile/src/services/preferences.ts` → `DEFAULT_PREFERENCES` (`themeMode: 'sunlitRoseCream'`) |
| Fonts | `apps/mobile/assets/fonts/*.ttf` + `apps/mobile/src/theme/fonts.ts` + `brand.config.ts` `customFonts` |
| Most user-facing copy | `apps/mobile/src/i18n/en.ts` (`STRINGS`) **and** inline strings inside `apps/mobile/src/screens/*.tsx` (many screen literals are not in i18n) |
| Worker / Supabase URLs, anon key, solo-demo gate | `apps/mobile/src/config.ts` + build-time `EXPO_PUBLIC_*` env vars |
| Worker HTTP routes | `apps/worker/src/index.ts` |
| Pairing / room DO logic, quotas, alarms, push | `apps/worker/src/ArshRoomDO.ts` |
| TURN minting behavior | `apps/worker/src/turn.ts` (+ secrets in Cloudflare) |
| Push notification title/body text | `apps/worker/wrangler.toml` → `[vars]` (`PUSH_TITLE`, `PUSH_BODY_*`) |
| Kiss recording length limits | `apps/mobile/src/services/audio.ts` (`SOFT_MIN_RECORD_MS`, `SOFT_MAX_RECORD_MS`, `UI_MAX_RECORD_MS`) and `src/types/models.ts` (`MIN_DURATION_MS`, `MAX_DURATION_MS`) |
| Moment photo/video quality & caps | `apps/mobile/src/types/models.ts` (`PHOTO_INSTANT_*`, `VIDEO_INSTANT_*`, `MAX_*`) + `services/photoCapture.ts`, `services/videoCapture.ts` |
| 3-second Undo window | `apps/mobile/src/services/momentSendQueue.ts` → `MOMENT_UNDO_WINDOW_MS`; Orb: `services/orbGesture.ts` → `ORB_UNDO_MS` |
| Delete-for-both behavior | `src/storage/db.ts` (`deleted_clip_ids`, `deleted_media_ids`), `src/services/runtime.ts`, `src/utils/protocol.ts` / `types/models.ts` (`DELETE_CLIP`, `DELETE_MOMENT`), UI in `VaultScreen.tsx` / `MediaVaultPanel.tsx` |
| SQLite schema / migrations | `apps/mobile/src/storage/db.ts` → `SCHEMA_VERSION` + migration list |
| Wire protocol frames & limits | `apps/mobile/src/types/models.ts` + codec/validators in `src/utils/protocol.ts` |
| Shuffle rules | `apps/mobile/src/utils/smartShuffle.ts` (`smartShuffle`, `favoritesFirstShuffle`) |
| Shake-to-Play threshold/cooldown | `apps/mobile/src/services/shakeToPlay.ts` (`GRAVITY_EARTH`, thresholds, cooldown) |
| Sleep queue pause/timer/fade | `apps/mobile/src/services/sleepQueue.ts` + prefs in `services/preferences.ts` |
| Orb gesture thresholds | `apps/mobile/src/services/orbGesture.ts` (`ORB_ACTIVATION_PX`, `ORB_CANCEL_ZONE_PX`, `ORB_HINT_MS`, `ORB_TAP_*`) |
| Haptics behavior | `apps/mobile/src/utils/haptics.ts` + `services/arrivalFeedback.ts` |
| Export / Backup modal & controls | `apps/mobile/src/screens/SettingsScreen.tsx`; containers in `src/backup/arshbak.ts` and `src/backup/parcel.ts` |
| CI / 16 KB gate / JDK version | `.github/workflows/android-16kb-gate.yml` |
| Android arm64-only build constraint | `apps/mobile/plugins/withArm64Only.js` + `app.config.ts` plugins |
| React Native Gradle plugin patch | `apps/mobile/scripts/patch-react-native-gradle-plugin.js` (run from `postinstall`) |
| Test shims / mocks | `apps/mobile/__mocks__/`, `apps/mobile/jest.config.js`; worker uses real workerd via `apps/worker/vitest.config.ts` |

---

## 1. Workspace map (everything outside the repo too)

```
/home/sathvik/Desktop/arshing/
├── arsh-monorepo/                  ← CANONICAL project (git repo, branch main, origin GitHub sathvikboina/arshing)
├── archive/                        ← READ-ONLY reference material (never build from or copy identity)
│   ├── README.md                   # states this is read-only UI/feature reference
│   ├── arsh-reference/             # original Google AI Studio / Kotlin + Jetpack Compose prototype (79 files)
│   ├── arsh-reference-snapshot.zip # snapshot of the reference tree
│   └── SHA256SUMS                  # snapshot hash
├── arsh-release/                   ← local release artifacts (organized by date)
│   ├── latest/2026-12-25/          # current CI build (SadaV1.0.0.apk / SadaV1.0.0.aab)
│   ├── latest/2026-12-24/          # previous CI build (arshv2.0.0.apk / arshv2.0.0.aab)
│   └── archive/2026-12-21/         # earlier local build (app-release-2026-12-21.apk / .aab)
├── arshv1.pdf                      ← frozen V1 spec
├── future feature not now.pdf      ← deferred-feature notes
├── Arsh_Codebase_Comparison.{md,pdf,docx}  ← comparison report: archived Kotlin prototype vs monorepo
└── (the old `arsh/` prototype folder is no longer at this level; it was archived as archive/arsh-reference)
```

Inside **`arsh-monorepo/`**:

```
arsh-monorepo/
├── README.md                       # product source of truth, commands, phases, verified vs blocked
├── package.json                    # root scripts only (test, typecheck, worker:dev/deploy, mobile:prebuild)
├── .gitignore                      # ignores node_modules, android/, ios/, .expo, .wrangler, .dev.vars, .env
├── name-change                     # ⚠ untracked local scratch file, intentionally NOT part of the app; do not commit/touch
├── .github/workflows/
│   └── android-16kb-gate.yml       # CI: tests → prebuild → release AAB/APK → zipalign + 16 KB ELF check → upload
├── docs/                           # all product docs + work logs (see §7)
└── apps/
    ├── mobile/                     # Expo SDK 58 React Native Android app (prebuild bare workflow)
    └── worker/                     # Cloudflare Worker + SQLite Durable Object control plane
```

**Git state conventions**
- `main` tracks `origin/main` (`git@github.com:sathvikboina/arshing.git`).
- `apps/mobile/android/` is **generated** by prebuild and gitignored — edit config/assets, never commit it.
- Work logs live in generated `docs/Arsh_Work_Log_2026-12-24.docx` / `.xlsx`. The old Markdown logs (`docs/work.md`, `docs/work-log-2026-12-24.md`) were intentionally removed — do not resurrect them unless asked.
- `name-change` is deliberately untracked. Leave it alone.

---

## 2. Repo at a glance

| Package | Stack | Entry point | Tests | Typecheck |
| --- | --- | --- | --- | --- |
| Root (`package.json`) | npm scripts orchestrating both apps | — | `npm test` | `npm run typecheck` |
| `apps/mobile` | Expo `~58.1.4`, React Native `0.88.2`, React `19.3.0`, TypeScript, Jest 30 + ts-jest | `index.ts` → `App.tsx` | `npm --prefix apps/mobile test` → **209/209 in 20 suites** | `npm --prefix apps/mobile run typecheck` |
| `apps/worker` | Cloudflare Workers, Wrangler `4.176.0`, SQLite Durable Object, Vitest `5.1.2` + `@cloudflare/vitest-plugin` | `src/index.ts` | `npm --prefix apps/worker test` → **32/32 in 2 files** | `npm --prefix apps/worker run typecheck` |

### Root commands (`arsh-monorepo/package.json`)

| Script | Does |
| --- | --- |
| `npm test` | Runs worker tests then mobile tests |
| `npm run typecheck` | `tsc --noEmit` for worker then mobile |
| `npm --prefix apps/worker run dev` | `wrangler dev -c wrangler.toml` (local Worker) |
| `npm --prefix apps/worker run deploy` | `wrangler deploy -c wrangler.toml` (staging; needs Cloudflare login + secrets) |
| `npm --prefix apps/mobile run prebuild` | `npx expo prebuild --platform android --clean` |
| `npx expo config --type public` (inside `apps/mobile`) | Dumps resolved Expo config; use to verify identity/permissions/plugins |

### Build-time env vars

| Variable | Where read | Default if unset | Notes |
| --- | --- | --- | --- |
| `EXPO_PUBLIC_WORKER_URL` | `apps/mobile/src/config.ts` | `https://arsh-control-plane-staging.sathvikboina07.workers.dev` | Worker base URL |
| `EXPO_PUBLIC_SUPABASE_URL` | `apps/mobile/src/config.ts` | `https://tpbyitjtxnruhljmtjdx.supabase.co` | Supabase Realtime signaling only (no DB/storage) |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | `apps/mobile/src/config.ts` | publishable key in source | Safe-to-ship client key |
| `EXPO_PUBLIC_ENABLE_SOLO_DEMO` | `apps/mobile/src/config.ts` → `isSoloDemoEnabled()` | off | Must be exactly `'true'` for offline demo/solo mode; off in release |

### Worker secrets / vars / bindings

Secrets in Cloudflare (`npx wrangler secret put …`), **never** committed: `TURN_KEY_ID`, `TURN_API_TOKEN` (Cloudflare Calls ephemeral TURN; 300 s TTL), optional `EXPO_ACCESS_TOKEN` (Expo push). Retired: `TURN_USERNAME` / `TURN_PASSWORD` (static ExpressTURN).
`apps/worker/wrangler.toml` also declares: `name = "arsh-control-plane-staging"`, `compatibility_date = "2026-02-24"`, `ROOM_DO` SQLite DO binding (`ArshRoomDO`, migration tag `v1`), rate limiters `REGISTER_LIMITER` (5/60 s) and `CLAIM_LIMITER` (10/60 s), and `[vars] PUSH_TITLE`, `PUSH_BODY_CLIP_WAITING`, `PUSH_BODY_PARTNER_HERE`.
Local secrets file (gitignored): `apps/worker/.dev.vars`.

---

## 3. Mobile app — `apps/mobile/`

### 3.1 Boot flow

`index.ts` → `App.tsx`:

1. `registerRootComponent(App)`.
2. `App` wraps `AppShell` in `ThemeProvider` (passed `sleepActive` from `AppShell`).
3. `AppShell` loads bundled fonts (`useFonts(FONT_ASSETS)`), calls `runtime.enterApp()`, then routes:
   - `boot === 'loading'` → branded loading screen.
   - `boot === 'pairing'` → `PairingScreen` (or relink flow with `initialRelink`).
   - `boot === 'main'` → bottom tabs **Home / Vault / Settings**; tab state here.
4. `HomeScreen` internally swaps its dashboard for `OrbHome` when `preferences.homeStyle === 'orb'`.
5. `StatusBar` style follows the active palette (`light` for dark green, `dark` otherwise).

### 3.2 Branding, assets, and app config

| File | What lives there |
| --- | --- |
| `src/branding/brand.config.ts` | `BRAND`: `displayName: 'Sada'`, `slug: 'arsh'`, `applicationId: 'com.sathvik.voicejar'`, `deepLinkScheme: 'arsh'`, asset paths, `splashBg`, adaptive icon block, `privacyPolicyUrl`, `supportEmail`, `features` flags, `copy.cameraPermission`. Also documents that the internal feature name `photoInstants` is compatibility-only (UI says Moments). |
| `app.config.ts` | Expo config: name/slug/version `0.1.0`, orientation, `userInterfaceStyle: 'dark'`, scheme `['arsh']`, icon paths, Android package, `allowBackup: false`, adaptive icon, permissions `['RECORD_AUDIO','CAMERA','INTERNET']`, `arsh://pair` intent filter, plugin list (`./plugins/withArm64Only`, `expo-splash-screen`, `expo-secure-store`, `expo-sqlite` with `withSQLiteVecExtension: false`, `expo-audio`, `expo-camera` with `recordAudioAndroid: true`), `extra` privacy/support. |
| `assets/` | Icons/splash (see §0) and `assets/fonts/fraunces.ttf`, `assets/fonts/plus_jakarta_sans.ttf`. |
| `src/config.ts` | `CONFIG` (worker/Supabase URLs, anon key, `requestTimeoutMs: 15_000`), `ICE_SERVERS_FALLBACK`, `isSoloDemoEnabled()`. |
| `src/i18n/en.ts` | `STRINGS` — pairing, nav, vault tab labels, warm empty states, send/undo/delete copy. **Not all copy lives here**; check screens for literals. |

**Feature flags (`BRAND.features`):** `keepsakeV11: true`, `sunlitRoseCreamTheme: true`, `customFonts: true`, `mediaVault: true`, `photoInstants: false` (Moments capture/P2P kept off until device QA sign-off).

### 3.3 Screens — `src/screens/`

| File (lines) | Role / what you'll find |
| --- | --- |
| `PairingScreen.tsx` | Pairing + relink UI: `ArshMark` hero, trust line (*"Your clips stay on your phones · No cloud storage of your clips"*), 3-step hint, name entry, create room, scan partner QR, `Share Invite Link` via native share sheet, solo demo entry (build-gated), waiting/invite expiration + regenerate, 6-digit safety-code confirmation, mismatch state, WebRTC/signaling setup. |
| `HomeScreen.tsx` | Classic Home dashboard + recording: `ArshMark` header with filled `HeartIcon`, presence (`Waiting for <Partner>` / `Connected`), **Kisses** and **Moments** counters, `Play All` (favorites-first), arrival banner, layered halo press-and-hold orb (`MicIcon`), optional note + mood chip, `I'm here` nudge, circular SVG `CameraIcon` Moments button, mic permission `Open Settings` recovery (`canAskAgain === false`), low-storage banner, Shake-to-Play, toast/Undo. Renders `<OrbHome>` when preference `homeStyle === 'orb'`. |
| `OrbHome.tsx` | Optional minimalist Orb canvas: animated breathing Orb with `ArshMark` core, SVG Moment/Kiss cues (Moments cue/sheet gated by `photoInstantsEnabled`), partner/unread pulse, low-opacity SVG Vault/Settings row, pull-down Kiss capture + 3 s Undo, `Animated.spring` threshold scale transitions, low-mic metering warning (after 700 ms when `metering != null`), `Open Settings` mic recovery, haptic ticks, background cleanup. |
| `VaultScreen.tsx` | Vault: **Kisses** / **Moments** section tabs, sub-tabs Received / Sent / Favorites, per-Kiss card with SVG `PlayIcon`/`StopIcon`/`StarIcon`, delivery/retry (`Waiting for partner`), single **Delete** = delete for both, `Smart shuffle` / `Stop` button, collapsed **`Sleep`** toggle pill opening the **Sleep Audio Queue** panel (stays expanded and non-collapsible while active), warm `ArshMark` empty-state card, Shake-to-Play wiring. |
| `MediaVaultPanel.tsx` | Moments vault panel inside Vault: header + `Moments` camera button + `Import`, parcel controls (`Seal full vault`, `Open parcel`, password field), media cards (photo preview, SVG `PlayIcon` video preview hint, `Muted`/`Locked` badges, SVG `StarIcon`, note/mood/time/favorite/lock edit, `Retry send`, `Seal kiss`, single **Delete** for both). |
| `PhotoInstantSheet.tsx` | Unified Moments camera sheet (filename is legacy internal naming): tap shutter = photo, hold = video (720p, max 30 s, `< 1.0 s` discarded), close/flash/Flip, mic mute toggle, live progress, camera/mic permission states, background pause message, 3 s **Undo** toast. |
| `SettingsScreen.tsx` | Settings: compact **`Export / Backup`** modal (`.arshbak` export/restore with monthly backup + password-manager hints, ARSHK1 parcel seal/open, opt-in 90-day reclaim, `Clear Local Jar`, OEM Unrestricted battery tip), **Keepsake playback** (`Home style` Classic/Orb on first page, `Palette`, `Shake-to-Play`, `App lock active`, `Gentle haptics`, `Bedside Dim`), **Pairing** info (`You`, `Partner`, `Mode`, relink controls), collapsed **`Advanced`** card (**Mix presets** + **Deletion ledger** diagnostics), Privacy Policy link, Refresh storage. |

### 3.4 Components — `src/components/`

| File | Role |
| --- | --- |
| `Icons.tsx` | Custom `react-native-svg` brand mark (`ArshMark`) and monoline UI icons (`HeartIcon`, `MicIcon`, `CameraIcon`, `HomeIcon`, `VaultIcon`, `SettingsIcon`, `ChevronUpIcon`, `ChevronDownIcon`, `ChevronRightIcon`, `PlayIcon`, `StopIcon`, `StarIcon`, `MoonIcon`, `ShuffleIcon`). |
| `PillButton.tsx` | Shared rounded action button with soft rose shadow and `colors.onAccent` primary contrast. |
| `SurfaceCard.tsx` | Shared card/surface container with soft rose ambient elevation. |
| `StatusBadge.tsx` | Small status chip used across screens. |

### 3.5 Services — `src/services/`

| File (lines) | Responsibility |
| --- | --- |
| `runtime.ts` (897) | **Central app orchestrator** + observable snapshot (`getSnapshot`, `subscribe`). Owns TransferEngine + ManifestSyncService + SyncSession + SignalingClient + lifecycle. Public actions include `initialize`, `enterApp`, `refresh`, `getClips`, `recordClip`, `deleteClip`, `toggleFavorite`, `markPlayed`, `setMoodTag`, `setTimeOfDayTag`, `setClipLocked`, mix presets, `retryClip`, `sendImHere`, `exportBackup`, `restoreBackup`, `reclaimOldClips`, `clearLocalJar`, `getMediaItems`, `importLocalMedia`, `sendMoment`/`sendPhotoInstant`/`sendVideoInstant`, `undoSendMoment`, `retryMediaItem`, `markMediaSeen`/`markKissesSeen`, `updateMediaItem`, `deleteMediaItem`, `getMediaStorageBytes`, `exportMediaParcel`/`importMediaParcel`, `relink`, `dispose`. |
| `pairing.ts` (382) | Pairing sagas + Worker control-plane client; persists pending state in Keystore before network calls; immutable op ids for retry idempotency. |
| `signaling.ts` (119) | Supabase Realtime Broadcast signaling on `room:<roomId>` (untrusted relay, zero DB tables); verifies envelopes before WebRTC. |
| `signalingEnvelope.ts` (101) | Pure HMAC-authenticated signaling envelope helpers; skew limit `SIGNALING_MAX_SKEW_MS = 60_000`. |
| `webrtc.ts` (428) | WebRTC `RTCPeerConnection` + DataChannel `arsh-sync-v1` session; DTLS, `PROFILE_SYNC` / `SAFETY_CONFIRM` pre-verification gate, ICE handling. |
| `transfer.ts` (1351) | Audio transfer engine: single-flight per direction, RAM-buffered single-write receiver, ordered reliable DataChannel chunks, ACK/NACK, backoff/retry, duplicate guard/repair, `DELETE_CLIP` / delete-for-both handling. |
| `manifestSync.ts` (406) | Section 8 `MANIFEST_SYNC` snapshot reconciliation (truth table applied in one SQLite transaction; never broadcasts local tombstones/personal metadata). |
| `lifecycle.ts` (177) | AppState teardown with bounded wait + 5-step cold-start recovery; purge/quarantine rules. |
| `audio.ts` (344) | Recording options (AAC-LC mono `.m4a`), pure audio helpers, `PlaybackController`, `pauseActivePlaybackForRecording` + `registerPlaybackInterrupt` for video capture. Limits in constants at top. |
| `sleepQueue.ts` (242) | Sleep Audio Queue state machine: weighted-shuffle looping, 1–30 s pause gap, timer, 30 s quadratic fade, reshuffle/loop. |
| `shakeToPlay.ts` (158) | Foreground-only Shake-to-Play gate (2.45 g threshold, 4 s cooldown, exclusions: app lock, background, camera sheet, Orb busy); light haptic + 2.5 s toast (`SHAKE_TOAST_MS`). |
| `preferences.ts` (146) | `AppPreferences` persisted in SecureStore under `arsh_playback_prefs_v1`; defensive normalization; defaults listed in `DEFAULT_PREFERENCES` (theme `sunlitRoseCream`, shake on, lock off, pause gap 2 s, timer 30 min, fade on, bedside dim off, cameraMuted off, haptics on, homeStyle `classic`). |
| `push.ts` (56) | Throttled Expo/FCM push nudge; payload carries only allowlisted template + token (+ sender name for Moments). |
| `restore.ts` (464) | Journal-first `.arshbak` restore with staging + deterministic cold-start recovery; never clobbers pre-existing Vault files. |
| `relink.ts` (207) | Crash-recoverable relinking saga; pending relink persisted before network; reuses immutable op ids. |
| `mediaVault.ts` (417) | Phase 3 local media vault service: import/delete/export/import parcels, checksum verification, duplicate UUID/preset skipping, single-Kiss import as received, rollback on partial failure. |
| `photoCapture.ts` (106) | Moments photo normalization: decode ≤ 1440 px, re-encode JPEG 0.82 (strips EXIF/GPS), validate magic + 8 MiB cap, cleanup raw cache file. |
| `videoCapture.ts` (97) | Moments video validation: duration 1–30 s, MP4 `ftyp` magic, 50 MiB cap, cleanup temp file in `finally`. |
| `momentPermissions.ts` (63) | Pure camera/mic permission-state reducer (camera required; mic optional with denied hint). |
| `momentSendQueue.ts` (51) | 3 s Undo grace window (`MOMENT_UNDO_WINDOW_MS = 3_000`) delaying P2P pump; Undo deletes queued row/file. |
| `cameraSession.ts` (12) | Process-wide `isCameraSheetOpen` flag letting Shake/playback react to camera sheet open/close. |
| `arrivalFeedback.ts` (32) | `ArrivalHapticBatcher` (300 ms batching) so bursts produce one gentle haptic. |
| `orbGesture.ts` (195) | Pure Orb gesture/controller helpers: activation 64 px, cancel zone 24 px, hint 2500 ms, Undo 3000 ms, tap slop 8 px / 350 ms, short-Kiss discard, background reset. |

### 3.6 Storage — `src/storage/`

**`db.ts`** — SQLite via `expo-sqlite`, WAL, foreign keys ON, forward-only migrations, **`SCHEMA_VERSION = 6`**, **7 tables**:
`couple_profile`, `clips`, `deleted_clip_ids`, `seen_nonces`, `mix_presets`, `media_items`, `deleted_media_ids`.
Migrations: v1 base → v2 keepsake (`clips.mood_tag`, `time_of_day_tag`, `is_clip_locked`, `mix_presets`) → v3 `media_items` → v4 Moment sync queue/retry columns/index → v5 `media_items.is_muted` → v6 `deleted_media_ids` (Moments delete-for-both tombstones). Full API and SQL live here (profile, clips, tombstones, manifest snapshot, restore, media CRUD, reclaim/clear, backup payloads, cold-start cleanup). Audit doc: `docs/phase-1-sqlite-schema-audit.md`.

**`fs.ts`** — app-private directories under `<documentDirectory>/arsh/` (`DIR_NAMES`):
`arsh/db`, `arsh/vault` (Kiss `.m4a` files named `<clipId>.m4a`), `arsh/kisses` (Moments/imported media), `arsh/tmp/transfers`, `arsh/restore_staging`, `arsh/quarantine`. Exposes `FileStore` adapter, `vaultFile`, `tempTransferFile`, `wipeTempTransfers`, `sha256FileHex`, `availableDiskBytes`, etc.

**`keystore.ts`** — Android Keystore via `expo-secure-store`; keys: `arsh_room_id`, `arsh_shared_secret`, `arsh_device_token`, `arsh_device_id`, `arsh_active_invite`, `arsh_pending_registration`, `arsh_pending_pairing`, `arsh_pending_relink` (chunked JSON helper, 1200-char parts). Secrets/saga state never go in SQLite, logs, or backups.

**`services/preferences.ts`** — separate SecureStore key `arsh_playback_prefs_v1` for user playback/theme prefs (not part of SQLite/backups).

### 3.7 Theme — `src/theme/`

| File | Role |
| --- | --- |
| `tokens.ts` | Raw `colors` (dark-green base), `Palette` type, `darkGreenPalette`, `sunlitRoseCreamPalette`, `bedsideDimPalette`, `getPalette`, `fontFamilies` (`heading` Fraunces, `body` Plus Jakarta Sans), `spacing`, `radii`, `typeScale`. |
| `ThemeProvider.tsx` | `resolveTheme(prefs, sleepActive)` chooses Bedside Dim during active Sleep Audio (if pref on), else Sunlit Rose Cream when flag + pref, else dark green; exposes `useTheme()` + `fontStyles()`. |
| `fonts.ts` | `FONT_ASSETS` mapping `require('../../assets/fonts/*.ttf')`. |

### 3.8 Utils — `src/utils/`

| File | Role |
| --- | --- |
| `clips.ts` | Shared clip playback helpers (`clipFileUri`, `isPlayable`, `toPlayable`) used by `HomeScreen`, `OrbHome`, and `VaultScreen`. |
| `crypto.ts` | HKDF-SHA256 key separation (salt = UTF-8 roomId) + pairing proof crypto; wraps `react-native-quick-crypto`. |
| `pairingLink.ts` | Build/parse `arsh://pair?r=<roomId>&s=<sharedSecret>&i=<invite>&n=<encodedName>&v=<pairingVersion>`. |
| `protocol.ts` | Wire codec + validators for JSON/binary frames and caps. |
| `keepsakeMeta.ts` | Six `MOOD_TAGS`, four time-of-day buckets (`05–11 Morning`, `12–16 Afternoon`, `17–20 Evening`, else `Late Night`), auto classification, friendly timestamp formatting. |
| `smartShuffle.ts` | Weighted `smartShuffle` (base 1, +3 favorite, +3 unplayed, +2 stale ≥14 days) and `favoritesFirstShuffle` (unlocked favorites first, then others, shuffled within groups). |
| `media.ts` | Vault path confinement (`kisses/`), filename regex, extension allowlist, magic-byte sniffing, declared-type agreement, caps. |
| `haptics.ts` | Warm-haptics wrapper: no-ops when `hapticsEnabled` is off, swallows hardware errors. |
| `time.ts` | Friendly timestamps (`Just now`, `Today, 11:42 PM`, `Yesterday`, `Dec 22`). |

### 3.9 Backup containers — `src/backup/`

| File | Format | Notes |
| --- | --- | --- |
| `arshbak.ts` (779) | ARSH1 `.arshbak` | `[ "ARSH1" ][ headerLenBE ][ headerJson ][ AES-256-GCM ciphertext ][ 16B tag ]`; header as AAD; PBKDF2-HMAC-SHA256 default 600k (310k–2M accepted), 10+ char password; allowlisted ZIP entries/caps. |
| `parcel.ts` (903) | ARSHK1 `.arsh` keepsake parcel | Same envelope shape with magic `ARSHK1`, AAD header, PBKDF2 default 600k, AES-256-GCM, 10+ char password, 500 entries / 2 MiB manifest / 50 MiB file / 250 MiB total caps, path/symlink/duplicate/checksum/size validation, disk reserve. |

### 3.10 Models & limits — `src/types/models.ts`

Everything wire- and storage-related is typed here: constants (`WIRE_PROTOCOL_VERSION`, DataChannel label `arsh-sync-v1`, frame/audio caps, retry/backoff, timeouts, media caps, `PHOTO_INSTANT_*`, `VIDEO_INSTANT_*`), enums (`MOOD_TAGS`, `TIME_OF_DAY_TAGS`, `MEDIA_TYPES`, `ALLOWED_MEDIA_EXTENSIONS`, `MEDIA_SYNC_STATES`), row types (`ClipRow`, `MediaItemRow`, etc.), and frame interfaces: `PROFILE_SYNC`, `SAFETY_CONFIRM`, `NACK`, `CLIP_META`, `CLIP_END`, `ACK`, `CLIP_ABORT`, `DELETE_CLIP`, `DELETE_MOMENT`, `MANIFEST_BEGIN/PAGE/END/WANT/ABORT`. `PRE_VERIFICATION_ALLOWED_TYPES = ['PROFILE_SYNC','SAFETY_CONFIRM']`.

Key limits: audio max 256 KB, chunk 16 KB, duration 500 ms–8500 ms (UI cap 8 s); photo JPEG ≤ 1440 px / 8 MiB / quality 0.82; video 720p, 1–30 s, 50 MiB; media item 50 MiB, parcel total 250 MiB; note 120 chars.

### 3.11 Mocks, plugins, scripts

| Path | Role |
| --- | --- |
| `__mocks__/expo-sqlite.ts` | Node `node:sqlite` backed shim for Jest. |
| `__mocks__/expo-file-system.ts` | Temp-dir filesystem shim. |
| `__mocks__/expo-secure-store.ts` | In-memory SecureStore. |
| `__mocks__/expo-audio.ts`, `expo-image-manipulator.ts`, `expo-haptics.ts` | Native module shims. |
| `__mocks__/quick-crypto-node.ts` | Node crypto mapping for `react-native-quick-crypto`. |
| `plugins/withArm64Only.js` | Expo config plugin forcing `reactNativeArchitectures=arm64-v8a`. |
| `scripts/patch-react-native-gradle-plugin.js` | `postinstall` patch removing foojay plugin portal lookup from RN Gradle plugin; idempotent. |
| `jest.config.js` | Jest roots/transform + moduleNameMapper to `__mocks__`. |
| `tsconfig.json` | Mobile TypeScript config. |

---

## 4. Worker — `apps/worker/`

| File | Role |
| --- | --- |
| `src/index.ts` | Fetch handler + routing. Requires headers `X-Arsh-Room-Id` (UUIDv4), `X-Arsh-Device-Id` (UUIDv4), `Authorization: Bearer …`; derives token hash server-side; edge rate limits; dispatches to `ROOM_DO` named by room id. Routes: `POST /pair/register`, `POST /pair/claim`, `GET /pair/status`, `POST /pair/regenerate-invite`, `POST /pair/revoke`, `POST /turn-credentials`, `POST /push-nudge`. |
| `src/ArshRoomDO.ts` | `ArshRoomDO extends DurableObject<Env>`: SQLite tables `rooms`, `devices`, `op_receipts`, `quotas`; idempotent op receipts, invite regeneration, revoke, abandonment alarm, quota tracking, push send to Expo. Declares `Env` (`ROOM_DO`, limiters, `TURN_KEY_ID?`, `TURN_API_TOKEN?`, `EXPO_ACCESS_TOKEN?`, `PUSH_*`). |
| `src/turn.ts` | Ephemeral Cloudflare Calls TURN credential minting (`TURN_CREDENTIAL_TTL_SECONDS = 300`), fail-closed (`TURN_UNCONFIGURED`, `TURN_UPSTREAM_ERROR`), ICE server normalization. |
| `src/helpers.ts` | Regexes (`HEX_64`, `UUID_V4`, `EXPO_PUSH_TOKEN`), `sha256Hex`, `constantTimeEqualHex`, `extractBearer`, `jsonResponse`, optional body token-hash verification. |
| `wrangler.toml` | Worker name/compat date/DO binding/migration/ratelimits/vars (see §2). |
| `worker-configuration.d.ts` | Generated types (`npx wrangler types`); regenerate rather than hand-edit. |
| `vitest.config.ts` | `cloudflareTest` plugin loading `wrangler.toml`; tests under `test/**/*.test.ts`. |
| `test/pairing-do.test.ts` | Pairing/DO/rate-limit/alarm/quota coverage. |
| `test/turn.test.ts` | TURN minting tests. |

---

## 5. Tests & what they cover

**Mobile (`apps/mobile/__tests__/`, 20 suites, 209 tests):**

| Suite | Covers |
| --- | --- |
| `arshbak.test.ts` | ARSH1 backup tampering/validation |
| `branding.test.ts` | Frozen production branding/identity |
| `clips.test.ts` | Clip playback URI/playability/PlayableClip helpers |
| `crypto.test.ts` | HKDF-SHA256 separation + pairing crypto |
| `db.test.ts` | SQLite schema audit, migrations (v1/v2/v3), CHECK constraints |
| `lifecycle.test.ts` | Backgrounding teardown/cold-start recovery |
| `manifestSync.test.ts` | Manifest reconciliation truth table |
| `orbHome.test.ts` | Home style preference + Orb gesture math (10 tests) |
| `pairingLink.test.ts` | Pairing link parse/build |
| `phase2.test.ts` | Keepsake metadata, shuffle, shake gate, sleep queue, theme prefs |
| `phase3.test.ts` | Media path confinement, format validation, vault CRUD, ARSHK1 parcels, rollback |
| `phase4.test.ts` | Moments: schema v3→v4, capture validation, send/undo/retry, delete-for-both |
| `phase5-warm.test.ts` | Warm haptics wrapper, timestamps, arrival batching |
| `playAllFavorites.test.ts` | Favorites-first Play All ordering |
| `protocol.test.ts` | Binary audio frame codec |
| `relink.test.ts` | Lost-phone relink + restore + manifest recovery |
| `restore.test.ts` | Journal-first restore/crash recovery |
| `settingsExportBackup.test.ts` | Compact Export / Backup row + modal |
| `signalingEnvelope.test.ts` | Signaling envelope HMAC/replay |
| `transfer.test.ts` | Binary/meta validation, transfer flows, delete handling |

Shared helper: `__tests__/helpers.ts`.
**Worker:** `test/pairing-do.test.ts` + `test/turn.test.ts` (32 tests).

Run individually: `npm --prefix apps/mobile test -- orbHome` or `npx jest <pattern>` in `apps/mobile`.

---

## 6. CI, Android build, release

`/.github/workflows/android-16kb-gate.yml` — **Test AN**, triggers on push/PR/manual:

1. **`verify-tests`** (Node 22): worker `npm ci` → `typecheck` → `test`; mobile `npm ci` → `typecheck` → `test`.
2. **`build-and-verify-16kb`** (needs verify-tests): JDK 17 (Temurin) pinned; `npx expo prebuild --platform android --clean`; asserts `reactNativeArchitectures=arm64-v8a` and `expo.sqlite.withSQLiteVecExtension=false` in `android/gradle.properties`; `./gradlew bundleRelease assembleRelease`; `zipalign -P 16 -c -v 4` on release APK; unzips AAB and checks every `.so` `PT_LOAD p_align >= 0x4000` via `readelf`; fails if sqlite-vec `.so` present with bad alignment; uploads APK + AAB artifacts (14 days).

Related build knobs:
- `apps/mobile/plugins/withArm64Only.js` → arm64-v8a only (x86/32-bit Fresco/Hermes/WebRTC/RN libs are 4 KB aligned and excluded).
- `apps/mobile/app.config.ts` → `expo-sqlite` plugin `withSQLiteVecExtension: false` (excludes 4 KB-aligned `vec.so`).
- `apps/mobile/scripts/patch-react-native-gradle-plugin.js` → removes foojay plugin portal resolution; runs on `npm install` (`postinstall`).
- `apps/mobile/app.config.ts` → `android.allowBackup: false` blocks Google Drive auto-backup.
- Release artifacts (local, outside git): `../arsh-release/latest/2026-12-25/SadaV1.0.0.apk` / `.aab` (CI build `b1f7cf6`, also published at GitHub release `sada-v1.0.0`); previous build in `latest/2026-12-24/`, older build archived at `archive/2026-12-21/`.
- Generated native project (gitignored): `apps/mobile/android/` (contains `app/src/main/AndroidManifest.xml`, `MainActivity.kt`, `MainApplication.kt`, `res/…`, gradle files). Recreate with prebuild; don't edit by hand.

---

## 7. Docs map — `docs/` (and sibling reference files)

| File | What it is / when to read it |
| --- | --- |
| `../README.md` | Primary product source of truth: Kisses vs Moments, capture/send, delete-for-both, compact Export/Backup, favorites-first Play All, Sunlit Rose Cream default, Orb Home, schema v6, verified vs blocked gates, commands. |
| `docs/where-everything-is.md` | **This file** — codebase map / index of everything. |
| `docs/Arsh_Work_Log_2026-12-24.xlsx` | Spreadsheet work log (sheets: Summary, Timeline, Verification, Inspired From Archive, Not Copied, Open Gates, Next Steps). Canonical work log; root `../Arsh_Work_Log_2026-12-24.xlsx` is older. |
| `docs/Arsh_Work_Log_2026-12-24.docx` | Word version of the work log. Canonical work log; root `../Arsh_Work_Log_2026-12-24.docx` is older. |
| `docs/phase-1-sqlite-schema-audit.md` | Column-by-column SQLite audit, reconstructed tables, schema v6 invariants, open sign-off. |
| `docs/phase-2-keepsake.md` | Phase 2 spec: flags, palettes/typography, v2 migration, metadata, shuffle/Play All, Shake, Sleep queue, warm polish, Home style, backup compatibility. |
| `docs/phase-3-media-vault.md` | Phase 3 V1.2: local media vault under `arsh/kisses`, v3+ schema evolution, ARSHK1 parcel crypto/caps, UI, local/parcel boundary for non-Moment media. |
| `docs/phase-3-1-photo-instants.md` | Moments spec (filename kept for links): flag, schema v4–v6, photo/video pipelines, wire transfer, delete-for-both, UI/lifecycle, device QA gates. |
| `docs/device-release-gates.md` | Verified vs blocked release/device gates and evidence requirements (includes docs-sync gate row). |
| `../archive/README.md` | Why the Kotlin prototype is read-only and what must not be reintroduced. |
| `../Arsh_Codebase_Comparison.md` (+ `.pdf`/`.docx`) | Full comparison of archived Kotlin prototype vs monorepo (architecture, features, security, status). |
| `../arshv1.pdf` | Frozen V1 spec (original source for V1 scope). |
| `../future feature not now.pdf` | Deferred feature notes. |

---

## 8. Generated files & things not to edit by hand

| Path | Why hands off |
| --- | --- |
| `apps/mobile/android/**` | Generated by `expo prebuild --platform android --clean`; gitignored. Change `app.config.ts` / plugins / assets, then re-run prebuild. |
| `apps/mobile/.expo/**` | Expo local state, gitignored. |
| `apps/worker/worker-configuration.d.ts` | Generated by `npx wrangler types`. |
| `apps/worker/.wrangler/**` | Local wrangler state, gitignored. |
| `apps/worker/.dev.vars`, `apps/worker/.env` | Local secrets, gitignored; never commit. |
| `node_modules/**`, lockfile churn | Use npm; don't hand edit `package-lock.json`. |
| `../archive/arsh-reference/**` | Read-only reference; never build/edit/copy identity. |
| `name-change` (repo root) | Untracked local scratch file; intentionally not part of the app. Leave untouched. |
| `docs/work.md`, `docs/work-log-2026-12-24.md` | Intentionally deleted Markdown work logs; work history now lives in the generated `.docx` / `.xlsx` logs. Don't restore without being asked. |
| `../arsh-release/**` | Local release artifacts (`latest/2026-12-25` SadaV1.0.0 + older builds); regenerate from CI/prebuild before shipping. |
| Root `../Arsh_Work_Log_2026-12-24.{docx,xlsx}` | Older duplicates; canonical logs are in `docs/`. |

---

## 9. Frozen identity & invariants (read before touching config)

- `applicationId` / Android package: **`com.sathvik.voicejar`** (never derive from display name).
- Deep link: scheme **`arsh`**, host **`pair`** → `arsh://pair` intent filter.
- `allowBackup: false`; release ships **`arm64-v8a` only**; `withSQLiteVecExtension: false`.
- Brand renames must not change application id, deep-link scheme, Keystore/SQLite identity, `.arshbak`, or `.arsh` parcels.
- Product vocabulary: **Kisses** = voice/audio; **Moments** = photos + muted/unmuted short videos. Internal names `photoInstants`, `photo_instant`/`video_instant`, `PhotoInstantSheet.tsx`, `arsh/kisses` are compatibility identifiers.
- Single **Delete** = delete for both (tombstones `deleted_clip_ids` / `deleted_media_ids`); 3 s Undo is only a local pre-dispatch cancel.
- Never reintroduce archived identity `com.aistudio.keepsake.mvqkrt` / `keepsake://pair`.

---

## 10. Current status snapshot (as of this doc)

- **Branch:** `main`; latest commit: `4966d1a feat(mobile): polish UI icons and release prep`. Current working tree has uncommitted asset/doc follow-ups (recolored brand PNGs, work-log/map updates).
- **Mobile tests:** 209/209 in 20 suites. **Worker tests:** 32/32 in 2 files. **Typecheck:** pass (worker + mobile).
- **Expo resolved config check:** package `com.sathvik.voicejar`, `allowBackup: false`, scheme `arsh`, `recordAudioAndroid: true`, `withSQLiteVecExtension: false`, `withArm64Only` plugin.
- **Worker dry run:** passed before the latest worker follow-ups; **pending re-run** for the current worker tree. `expo prebuild --platform android --clean` passed.
- **Feature flag:** `photoInstants: false` until physical device QA sign-off.
- **Blocked here (no Android SDK/NDK/JDK/device, no live Cloudflare/Supabase accounts):** on-device camera/mic matrix, orientation/EXIF/720p, audio focus, Undo/background behavior, two-phone delivery/delete-for-both/parcels, 16 KB AAB gate, warm UI/haptics, Orb drag/cancel/haptics/Moment launch. See `docs/device-release-gates.md`.
