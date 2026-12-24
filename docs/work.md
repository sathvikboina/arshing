# Work log — 2026-12-24

Repo: `arsh-monorepo/` (branch `main`)
Scope: production-hardening phases 0–1, Phase 2/V1.1 keepsake UX, Phase 3/V1.2 media vault + keepsake parcels, Phase 3.1 Moments + unified delete-for-both + compact Export / Backup + favorites-first Play All + warm UI polish, optional Orb Home, and the documentation/work-log sync.
Canonical app remains `apps/mobile`; archived `arsh/` was treated as read-only reference only.

## Summary

| Area | Result |
| --- | --- |
| Total commits covered | 28 through `435110e` (9 on 2026-12-21 + 19 on 2026-12-24), plus the documentation/work-log sync commit |
| Earlier project commits | 9 on 2026-12-21 (`54a8c40` → `d7f3ff5`) |
| Commits today | 19 (`2065b4d` → `435110e`: feature/fix/CI/docs) + docs sync commit |
| Worker tests | 32/32 pass (2 files) |
| Mobile tests | 206/206 pass in 19 suites |
| Typecheck | Worker + mobile pass (`npm run typecheck`) |
| Mobile Jest suites | Phase 1 + Phase 2 + Phase 3 `.arshbak`/restore/relink + Phase 3 V1.2 media/parcel + Phase 3.1 Moments/delete-for-both + warm UI + favorites-first Play All + settings Export/Backup + Orb Home |
| Schema | SQLite v6 (`deleted_media_ids`; v3 `media_items`, v4 Moment queue/retry, v5 `is_muted`) |
| Feature flags | `{ keepsakeV11, sunlitRoseCreamTheme, customFonts, mediaVault }` enabled; `photoInstants: false` (Moments scoped default-off until device QA) |
| Default UI | Sunlit Rose Cream + Fraunces / Plus Jakarta Sans default; dark-green toggle preserved; Classic Home default with optional Orb style |
| Product model | **Kisses** = voice/audio keepsakes; **Moments** = photos + muted/unmuted short videos; single **Delete** = delete for both |
| Frozen identity | `com.sathvik.voicejar`, `arsh://pair`, `allowBackup: false`, `arm64-v8a` only; verified with `expo config --type public`; no archived identity reintroduced |
| Docs added/updated | `README.md`, `phase-1-sqlite-schema-audit.md`, `phase-2-keepsake.md`, `phase-3-media-vault.md`, `phase-3-1-photo-instants.md`, `device-release-gates.md`, `work.md`, generated `Arsh_Work_Log_2026-12-24.docx` / `.xlsx` |

## Project history before today (from the first commit)

The repository's first commits are from **2026-12-21**. They built the V1 monorepo foundation before the 2026-12-24 hardening and Phase 2/3 work:

1. **`54a8c40` — `feat: Phase 0 worker/DO + Phase 1 pairing core`**
   - Initialized the monorepo (`package.json`, `.gitignore`, README), Expo mobile app config/assets, Worker config, and the `android-16kb-gate.yml` workflow.
   - Added the Cloudflare Worker/`ArshRoomDO` pairing + signaling backend, rate limits/alarms, and worker `pairing-do.test.ts`.
   - Added mobile pairing/signaling/WebRTC core, Keystore-backed identity, SQLite/filesystem base, shared models/crypto/protocol/pairing-link helpers, and unit tests (`crypto`, `pairingLink`, `protocol`, `signalingEnvelope`).

2. **`9402bf2` — `feat: Phase 2 transfer engine, manifest sync, lifecycle and V1 screens`**
   - Built the live transfer engine, manifest sync, lifecycle handling, audio recording/playback, runtime orchestration, push helper, and protocol frames.
   - Added the V1 screens (`Pairing`, `Home`, `Vault`, `Settings`) and App wiring.
   - Expanded SQLite/filesystem storage and added real Node-backed `expo-file-system`/`expo-sqlite` Jest shims plus transfer/manifest/lifecycle tests.

3. **`cf73f81` — `feat: Phase 3 backup, journal-first restore, relink saga and Settings controls`**
   - Implemented the `ARSH1` `.arshbak` backup container (AES-256-GCM + PBKDF2, allowlisted ZIP entries, caps).
   - Implemented journal-first restore with staging and cold-start recovery, plus the chunked relink saga preserving the vault.
   - Wired Settings backup/restore/reclaim/clear/relink controls and added `arshbak`, `restore`, and `relink` tests.

4. **`6075805` — `ci: verify JDK 17 and exclude 4KB sqlite-vec from release AAB`**
   - Added JDK 17 verification and disabled `withSQLiteVecExtension` so unpackaged 4 KB-aligned `vec.so` files do not enter the release AAB.

5. **`b64774e` — `chore: freeze Arsh production branding and live worker/Supabase endpoints`**
   - Froze production branding/live endpoint configuration (later corrected to the final `com.sathvik.voicejar` / `arsh://pair` identity in `856b402`).

6. **`5ed2008` — `feat(worker): serve ExpressTURN credentials from TURN_USERNAME/PASSWORD secrets`**
   - Added static ExpressTURN secret serving (replaced by ephemeral Cloudflare Calls TURN minting in `453fda3`).

7. **`3ce36b6` — `fix(android): ship arm64-v8a only so every packaged .so is 16 KB aligned`**
   - Added `withArm64Only.js` Expo plugin and CI checks so only 16 KB-aligned arm64 libraries ship.

8. **`6270aa7` — `ci(android): remove foojay plugin portal lookup from React Native Gradle build`**
   - Added `scripts/patch-react-native-gradle-plugin.js` (`postinstall`) to avoid the foojay plugin portal lookup during Gradle builds.

9. **`d7f3ff5` — `ci(android): upload release APK/AAB artifacts and allow manual runs`**
   - Updated the Android workflow to upload release artifacts and support `workflow_dispatch`.

### Pre-first-commit / workspace setup

Work before the first commit is represented by the initial project files in `54a8c40`, the two source specs (`../arshv1.pdf`, `../future feature not now.pdf`), the static comparison report (`../Arsh_Codebase_Comparison.*`), and the read-only archive (`../archive/arsh-reference/` + snapshot ZIP + SHA256SUMS) created from the original `arsh/` prototype during the Phase 0 cleanup.

## Commits today (chronological)

### Phase 0 — stabilization, CI gate, restore/transfer hardening, UI polish

1. **`2065b4d` — `fix(worker): extend abandoned-room alarm on invite regeneration`**
   - Extended the abandoned-room alarm when an invite is regenerated; added regression coverage in `apps/worker/test/pairing-do.test.ts`.

2. **`2be66c0` — `ci(android): run worker and mobile tests before 16 KB build gate`**
   - Updated `.github/workflows/android-16kb-gate.yml` to run worker and mobile tests before the Android 16 KB alignment gate.

3. **`9cac515` — `fix(mobile): harden restore, transfer, recovery and pairing verification`**
   - Hardened `.arshbak` parsing, journal-first restore, transfer retry/lifecycle handling, recovery/relink paths, WebRTC/runtime error handling, and pairing verification; added regression tests in `arshbak.test.ts`, `restore.test.ts`, `transfer.test.ts`.

4. **`16779b4` — `feat(mobile): refine dark green UI and add recording level meter`**
   - Refined shared components and four screens for the V1 dark-green look; added recording level meter support in Home/audio and updated theme tokens.

### Phase 1 — release gates, TURN minting, frozen identity, SQLite audit

5. **`453fda3` — `feat(worker): mint ephemeral Cloudflare Calls TURN credentials`**
   - Added `src/turn.ts` to mint short-lived Cloudflare Calls TURN credentials behind fail-closed quota controls; retired static ExpressTURN serving; updated room DO wiring and added `turn.test.ts`.

6. **`856b402` — `feat(mobile): freeze identity, gate solo demo, and version SQLite schema`**
   - Froze branding identity (`com.sathvik.voicejar`, `arsh://pair`) in `brand.config.ts`/`app.config.ts`.
   - Made Solo Demo Mode require `EXPO_PUBLIC_ENABLE_SOLO_DEMO=true` at build time (disabled by default).
   - Added SQLite schema audit tests, migration/version guard, `branding.test.ts`, and release-gate docs (`docs/phase-1-sqlite-schema-audit.md`, `docs/device-release-gates.md`).

### Phase 2 — V1.1 keepsake UX & comfort playback

7. **`570f2f3` — `feat(mobile): add Phase 2 keepsake schema, metadata helpers, and backup compatibility`**
   - SQLite `SCHEMA_VERSION = 2`; forward migration adding clip mood/time/lock columns + `mix_presets`.
   - Added mood/time metadata helpers, weighted smart shuffle utility, and optional Phase 2 metadata in `.arshbak` backups with backward-compatible restore defaults.

8. **`931c414` — `feat(mobile): add Phase 2 keepsake helpers, palettes, sleep queue, and shake gate`**
   - Added Sunlit Rose Cream + Bedside Dim palettes, bundled Fraunces/Plus Jakarta Sans fonts, ThemeProvider, and persisted playback preferences in SecureStore.
   - Added foreground-only Shake-to-Play gate (2.45 g threshold, 4 s cooldown, app-lock/background exclusion).
   - Added Sleep Audio Queue engine (pause gap, timer, 30 s quadratic fade, reshuffle/loop) and audio playback integration; added `phase2.test.ts` and expo-audio mock extensions.

9. **`57f687e` — `feat(mobile): wire Phase 2 keepsake UI and document release status`**
   - Wired Phase 2 flags `{ keepsakeV11, sunlitRoseCreamTheme, customFonts }` into App and four screens.
   - Added mood/time/lock editing, smart shuffle play-all, sleep queue controls, shake setting/cooldown UX, palette/font settings.
   - Documented Phase 2 in `docs/phase-2-keepsake.md` and updated README/release gates. Verified at this point: worker 32/32, mobile 131/131 in 13 suites, typecheck pass.

### Phase 3 — V1.2 local photo/video vault + `.arsh` parcels

10. **`dea80a7` — `feat(mobile): add Phase 3 local media vault schema, parcel crypto, and runtime actions`**
    - Added `BRAND.features.mediaVault`; media remained local-only and outside wire/manifest sync and `.arshbak` audio backup (later extended by the Phase 3.1 Moments P2P exception).
    - SQLite `SCHEMA_VERSION = 3` with append-only `media_items` migration, CHECK constraints, CRUD, metadata updates without `manifest_gen` bumps, `clearLocalJar` cleanup.
    - Added `arsh/kisses` storage dir and strict media helpers in `src/utils/media.ts`: canonical paths, extension allowlist/canonicalization, magic-byte sniffing, declared type agreement, 50 MiB file cap.
    - Added `src/backup/parcel.ts` ARSHK1 container: header AAD-authenticated AES-256-GCM, PBKDF2-HMAC-SHA256 default 600k (310k–2M accepted), 10-char password floor, allowlisted ZIP entries, traversal/symlink/duplicate/unreferenced rejection, 500-entry / 2 MiB manifest / 50 MiB file / 250 MiB total / disk-reserve caps.
    - Added `src/services/mediaVault.ts` import/delete/export/import with checksum verification, UUID + preset duplicate skipping, single-kiss import as `received`, and partial-failure rollback; added runtime actions and `mediaVersion` snapshot revision.

11. **`4424f18` — `feat(mobile): add media vault and parcel UI to Vault`**
    - Added Vault “Voice jar” / “Photos & videos” section tabs (later renamed **Kisses** / **Moments**); media section disables shake sensor effect.
    - Added `MediaVaultPanel.tsx`: multi-file import, photo previews, device video preview, note/mood/time/favorite/lock editing, delete confirmation, “Seal kiss”, “Seal full vault”, and “Open parcel” with 10+ char passphrase and mapped parcel errors.

12. **`5e138db` — `test/docs: cover Phase 3 media vault and document release gates`**
    - Added `__tests__/phase3.test.ts` (18 tests) covering path confinement, format sniffing/caps, local vault CRUD/clear, ARSHK1 AAD/KDF/password/header tampering, ZIP traversal/symlink/unreferenced/missing/spoof/checksum/size/duplicate/caps, two-phone full/single parcel round-trips, duplicate skipping, wrong-password cleanliness, and partial-import rollback.
    - Added SQLite v2→v3 migration + `media_items` CHECK tests in `db.test.ts`; added `docs/phase-3-media-vault.md` and updated README/gates.
    - Verification at this point: worker 32/32, mobile 151/151 in 14 suites, typecheck pass, `expo config --type public` loads Arsh/arsh with `allowBackup: false`.

### Documentation & work-log history

13. **`b5a2a2d` — `docs: add 2026-12-24 work log`**
    - Created the tracked 2026-12-24 work log with commits, verification, open gates, and next steps; linked it from README.

14. **`4eff709` — `docs: record archive inspiration in work log`**
    - Added provenance mapping archive inspiration to Phase 2/3 adaptations and listed what was deliberately not copied.

15. **`b3dd620` — `docs: expand work log with full project history`**
    - Added the 2026-12-21 first-commit history (9 commits), pre-first-commit note, and full-project commit counts.

16. **`50d38a3` — `docs: export work log to Excel and Word`**
    - Added `Arsh_Work_Log_2026-12-24.xlsx` (Summary, Timeline, Verification, Inspired From Archive, Not Copied, Open Gates, Next Steps) and `Arsh_Work_Log_2026-12-24.docx`.

17. **`f4b27f1` — `docs: correct work log commit counts`**
    - Corrected summary commit counts and completed project-history coverage.

### Follow-up — warm UI, Moments, unified delete-for-both, compact Export / Backup, favorites-first Play All

18. **`f011151` — `feat: warm UI and keepsake update (Moments, delete-for-both, backup)`**
    - **Warm UI/UX:** made Sunlit Rose Cream + bundled Fraunces / Plus Jakarta Sans the default with dark-green toggle preserved; added shared PillButton/SurfaceCard/Polaroid styling, warm copy/empty states, friendly timestamps (`Just now` / `Today, …` / `Yesterday`), quiet sync retry labels, persisted Gentle haptics, arrival haptic batching, Shake-to-Play light haptic + 2.5 s toast; kept Bedside Dim limited to active Sleep Audio.
    - **Moments (Phase 3.1, behind `photoInstants = false`):** unified camera sheet (`PhotoInstantSheet.tsx`) tap-to-photo / hold-to-video (720p, max 30 s, `< 1.0 s` silently discarded), mic mute toggle, `recordAudioAndroid: true`; photo JPEG ≤1440 px / 8 MiB and video MP4 1–30 s / 50 MiB validation + cache cleanup; 3 s Undo before P2P dispatch; persistent delivery, retry/backoff, duplicate-preserving receiver edits; pause active audio on recording start.
    - **Unified Delete for both:** single **Delete** replaces the split “Remove from my vault” / “Unsend for both” flow. Kisses reuse `deleted_clip_ids` + `DELETE_CLIP`; Moments add schema v6 `deleted_media_ids` + `DELETE_MOMENT`; offline tombstones queue and flush on verified reconnect; receivers delete/ACK and reject delayed/duplicate chunks or commits for tombstoned IDs. 3 s Undo remains a local pre-dispatch cancel without a tombstone.
    - **Settings:** compact **Export / Backup** row opens a modal containing `.arshbak` backup/restore, ARSHK1 parcel export/import, opt-in 90-day reclaim, Clear Local Jar, and tombstone diagnostics; removed bulky standalone daily storage-health block.
    - **Playback:** Home/Vault **Play All** uses favorites-first light shuffle (unlocked favorites first, then non-favorites, shuffled within groups; locked excluded); Sleep Audio Queue and Shake-to-Play retain weighted smart shuffle; no Custom Mix Builder UI.
    - **Worker + schema + tests:** bumped SQLite to v6, updated room DO/wrangler compatibility for worker follow-ups, and added/extended `phase4.test.ts`, `phase5-warm.test.ts`, `playAllFavorites.test.ts`, `settingsExportBackup.test.ts`, `transfer.test.ts`, `db.test.ts`, `phase2.test.ts` plus expo-haptics mock.
    - **Verification on final tree:** worker 32/32, mobile 206/206 in 19 suites, worker + mobile typecheck pass, `expo config --type public` confirms frozen identity, `allowBackup: false`, `recordAudioAndroid: true`, `withSQLiteVecExtension: false`, `withArm64Only`.

### Orb Home

19. **`435110e` — `feat(mobile): add optional Orb Home gesture canvas`**
    - Added persisted `homeStyle: 'classic' | 'orb'` preference (default `classic`) and Settings **Home style** Classic/Orb segmented toggle; switching updates Home immediately without restart.
    - Added `OrbHome.tsx`: animated breathing Orb, soft Moments/Kisses cues, partner names/unread pulse, low-opacity Vault/Settings navigation row, 2.5 s tap hint `Pull up for Moment · Pull down for Kiss`, Arrival/Sleep/Shake integration.
    - Added pure `orbGesture.ts` helpers/controller: pull down ≥64 px starts/sends a Kiss (release + 3 s Undo; `< 0.5 s` silently discarded), returning inside 24 px then releasing cancels; pull up ≥64 px opens the existing Moments camera sheet; haptic activation/transition ticks; backgrounding stops/discards active recording and resets orb.
    - Kept Shake-to-Play disabled while camera open or Orb is dragging/recording; updated `HomeScreen`, `App`, preferences, and docs/device gates.
    - Added `orbHome.test.ts` (10 tests) and extended `phase2.test.ts`; refreshed local verification to mobile 206/206 in 19 suites.

### Documentation sync + work-log refresh

- Updated tracked docs and stale source comments only (no application logic, schema, crypto, or test changes):
  - `README.md`: current product source of truth for Kisses/Moments, capture/send, single Delete-for-both, compact Export / Backup, favorites-first Play All, Sunlit Rose Cream default + dark-green toggle, Orb Home, schema v6, frozen identity, current 32/206 counts, and pending/blocked gates.
  - `docs/phase-1-sqlite-schema-audit.md`: current schema v6 invariants, `deleted_media_ids`, delete-for-both tombstone semantics.
  - `docs/phase-2-keepsake.md`: Sunlit Rose Cream default + dark-green toggle, favorites-first Play All vs weighted Sleep/Shake, warm polish, Home style, current migrations/counts.
  - `docs/phase-3-media-vault.md`: v6 current schema, **Moments** Vault tab/terminology, unified delete-for-both, compact Export / Backup, current counts/gates, clarified non-Moment local/parcel boundary.
  - `docs/phase-3-1-photo-instants.md`: Moments spec synced to schema v6, delete-for-both, 3 s Undo, mic/audio behavior, current verification and device gates; filename retained for links.
  - `docs/device-release-gates.md`: added documentation-sync gate row and refreshed Phase 2/3/3.1 evidence wording.
  - Stale product comments refreshed in `brand.config.ts`, `theme/tokens.ts`, `storage/db.ts`, and `screens/MediaVaultPanel.tsx`.
- Removed stale references to “Voice-only V1”, “Instants” as user-facing copy, split delete/“Remove from my vault”/“Unsend for both”, Custom Mix Builder UI, old dark-green-default claims, and outdated 151/172 test counts. Internal compatibility identifiers (`photoInstants`, `photo_instant`/`video_instant`, `PhotoInstantSheet.tsx`) remain documented as internal only.
- Refreshed `docs/work.md`, `docs/Arsh_Work_Log_2026-12-24.xlsx`, and `docs/Arsh_Work_Log_2026-12-24.docx` with commits `f011151`/`435110e`, current feature/schema/default details, verification snapshot, open gates, and next steps.
- Replaced the tracked `docs/work-log-2026-12-24.md` with `docs/work.md`; untracked `name-change` remains untouched.

### Codebase map doc (follow-up)

- Added `docs/where-everything-is.md`: a full hand-edit map covering logo/icon assets (`apps/mobile/assets/` → `brand.config.ts` → `app.config.ts`), workspace layout (canonical repo, read-only archive, release artifacts, PDFs, stale root copies), every screen/service/storage/theme/util/backup file, worker routes/DO/TURN/secrets, tests, CI/Android build, docs, generated/do-not-edit paths, frozen identity invariants, and an "I want to change X → edit Y" quick-reference table.
- Linked it from `README.md` and corrected the README work-log line to note `docs/work.md` is tracked (with generated `.docx`/`.xlsx` logs).

## Provenance — what was inspired by `archive/arsh-reference`

The archived prototype is the original Google AI Studio / Kotlin + Jetpack Compose Arsh app (`archive/arsh-reference/`, snapshot in `archive/arsh-reference-snapshot.zip`). It was used **read-only** as a UI/feature reference; the canonical implementation remains `arsh-monorepo/` and no Kotlin/Room code was copied wholesale.

### Inspired by / ported from the reference

| Monorepo area | Reference inspiration | How it was adapted |
| --- | --- | --- |
| Phase 2 metadata model | `KissEntity`, `KeepsakeDatabase` v2 migration, `MixPresetEntity` (mood tags, time-of-day tags, lock flag, mix presets) | Added SQLite v2 columns + `mix_presets` table, CHECK constraints, forward-only migration, and optional `.arshbak` metadata fields |
| Phase 2 visual design | Sunlit Rose Cream palette, Bedside Dim mode, bundled Fraunces + Plus Jakarta Sans typography | Added palette tokens, ThemeProvider, bundled fonts, and a persisted Settings toggle; Sunlit Rose Cream is now the default with dark green preserved as a toggle, and Bedside Dim is limited to active Sleep Audio sessions |
| Smart shuffle | `KeepsakeViewModel` weighted shuffle for comfort playback | Added deterministic `smartShuffle` with weights: base 1, +3 favorite, +3 unplayed, +2 stale ≥14 days, sampling without replacement; Sleep/Shake keep weighted shuffle; Play All uses favorites-first light shuffle |
| Shake-to-Play | `ShakeDetector` + smart-shuffle of unlocked favorites with cooldown | Added foreground-only gate (2.45 g threshold, 4 s cooldown, app-lock/background/camera/Orb-busy exclusion) wired to Expo Accelerometer, with light haptic + 2.5 s toast |
| Sleep Audio Queue | Sleep audio player with pause gap, timer, fade-out, reshuffle/loop, Bedside Dim | Added `SleepQueueEngine`, 1–30 s pause gap, optional timer, 30 s quadratic fade, reshuffle loop, and SecureStore prefs |
| Mood/time helpers | Six mood values, four time-of-day buckets, auto time-of-day classification | Ported vocabulary and boundaries (05–11 Morning, 12–16 Afternoon, 17–20 Evening, else Late Night) into `keepsakeMeta.ts` |
| Phase 3 local media vault | Serverless local "kisses" box for photos/videos with notes, mood/time, favorite/lock metadata | Added SQLite v3 `media_items` + app-private `arsh/kisses/` storage; imported media stays local/parcel-only and outside manifest sync/`.arshbak`, while camera-captured Moments are the explicit Phase 3.1 P2P exception |
| Phase 3 parcel UX | Single-kiss vs full-box encrypted export/import, manifest with items + presets, passphrase dialog, single-kiss import becomes partner/received, duplicate skipping, cleanup on error | Added ARSHK1 `.arsh` parcel service/UI, duplicate UUID + preset skip, single-kiss `received` direction, and partial-import rollback; Vault tab renamed Moments and Settings exposes compact Export / Backup row |
| Phase 3 caps/concepts | Allowlisted media extensions, `kisses/` folder prefix, 500 entries, 2 MiB manifest, 50 MiB file, 250 MiB total/parcel, 120-char note | Carried forward as stricter canonical rules (lowercase UUID filenames, magic-byte sniffing, exact path regex, central-directory + streaming bomb checks, disk reserve) |

### Deliberately not copied from the reference

- Weak archive crypto: reference `.arsh` used magic `ARSH`, 100k PBKDF2 iterations, 4-char minimum passphrase, and an unauthenticated header. The monorepo uses ARSHK1 with AAD-authenticated header, PBKDF2 default 600k (accepted 310k–2M), 10+ char password, AES-256-GCM, and strict ZIP validation.
- Weak path checks: reference used loose `..`/path checks. The monorepo enforces exact lowercase `kisses/kiss_<uuidv4>.<ext>` paths, extension allowlist, symlink/duplicate/unreferenced entry rejection, and checksum/size/magic verification.
- Archived identity: `com.aistudio.keepsake.mvqkrt` and `keepsake://pair` were never reintroduced; frozen identity stays `com.sathvik.voicejar` / `arsh://pair`.
- Product/architecture swap: no zero-server rewrite, no Room DB, no DataStore dependency, no Kotlin/Compose port. The Worker + SQLite DO, Supabase signaling, WebRTC/TURN transfer, journaled `.arshbak` restore, and Expo/React Native stack remain canonical.
- Reference features not currently ported: the reference CameraX capture implementation (Phase 3.1 uses Expo Camera instead), stitched video edit player, custom mix builder UI (Play All uses favorites-first light shuffle), biometric/PIN app lock, share-sheet/outbox video sharing, and push/nudge extras.

## Final verification snapshot

Executed on the final working tree on 2026-12-24:

- `npm test` (root): worker **32/32** (2 files) + mobile **206/206** in **19 suites** — pass.
- `npm run typecheck` (root): worker + mobile `tsc --noEmit` — pass.
- `npx expo config --type public` (mobile): loads branding; `package: com.sathvik.voicejar`; `allowBackup: false`; `arsh` scheme / `arsh://pair`; `recordAudioAndroid: true`; `withSQLiteVecExtension: false`; `withArm64Only` plugin.
- Schema is v6; Moments remain scoped behind `BRAND.features.photoInstants = false` until device QA sign-off.
- Docs stale-string grep pass: no user-facing Voice-only, Instants, Remove from my vault/split delete, Custom Mix UI, old dark-green-default claims, or outdated 151/172 counts.

## Known gaps / blocked gates (not verified here)

- No physical Android device / Android SDK/NDK/JDK or live Cloudflare/Supabase accounts in this environment.
- Phase 1 hardware/account gates remain open: API 36 file durability/fsync, SecureStore byte cap, `.m4a` size, WebRTC 256 KB loop, real W/X crash-kill tests, Test H two-phone pairing/relink/backup crash recovery, Test AL branding rename, I/J/K TURN/network tests, staging deploy + real TURN minting, release AAB 16 KB gate, PBKDF2 600k device timing.
- Phase 2 on-device QA remains open: shake sensor threshold/cooldown/background/app-lock/light haptic + 2.5 s toast, release font rendering, Sleep Audio Queue focus/fade, Sunlit Rose Cream/dark-green/Bedside Dim contrast, real v1→v2 upgrade with user data, Gentle haptics and friendly timestamp rendering.
- Phase 3 V1.2 on-device QA remains open: system file picker/SAF folder export/video preview, real older-version→v6 upgrade, 600k PBKDF2 parcel timing, near-cap large media, two-phone non-Moment parcel transfer.
- Phase 3.1 Moments on-device QA remains open: camera/mic permission matrix incl. camera-granted + mic-denied fallback, flash/flip/front soft flash, real-capture orientation/EXIF stripping/size (48–200 MP photos, 720p video), muted vs unmuted video, audio focus pause of voice/Sleep Audio Queue, 3 s Undo window/cleanup and background/kill behavior, low-storage/background mid-transfer recovery, two-phone offline/multi-chunk/duplicate/retry delivery, release AAB 16 KB alignment with `expo-camera` + `expo-image-manipulator`.
- Two-phone QA remains open for **delete-for-both** (online + offline queued tombstone flush, receiver delete/ACK, delayed/duplicate chunk rejection) and **favorites-first Play All**, plus warm visual/haptic QA and Orb Home drag feel/return-to-center cancel/haptics/Moment launch.
- Product/spec-owner sign-off on reconstructed SQLite columns/tables 3–4 remains open.

## Suggested next steps

1. Run Phase 1/2/3/3.1, delete-for-both, favorites-first Play All, warm UI, and Orb Home on-device QA on a physical Android release-like build and record evidence in `docs/device-release-gates.md`; keep `photoInstants` off until signed off.
2. Fix any device findings, then cut a signed `.aab` and complete the Play Console closed-testing upload with frozen identity.
3. Deploy worker staging and run the live TURN + two-phone signaling/transfer smoke test once accounts/secrets are available.
4. Obtain product/spec-owner sign-off on reconstructed SQLite schema pieces before production rollout.

---

## Late-evening UI, Icon & Pre-Publish Polish Session (2026-12-24)

### Branding, Icons & Android Native Assets
- Replaced all 6 default Expo wireframe PNG assets (`assets/icon.png`, `android-icon-foreground.png`, `android-icon-background.png`, `android-icon-monochrome.png`, `splash-icon.png`, `favicon.png`) with a custom warm Raspberry Rose (`#E05A7A`) → Peach Gold (`#F2B880`) heart-with-voicewave mark on Vanilla Blush (`#FFF8F5`), generated via Python/Pillow.
- Updated `src/branding/brand.config.ts` (`splashBg` and `adaptiveIcon.backgroundColor` from `#0F1115` → `#FFF8F5`).
- Synced all 25 Android native launcher/adaptive/monochrome `.webp` files (`mipmap-mdpi` through `mipmap-xxxhdpi`, 5 densities × 5 files) plus 5 `drawable*/splashscreen_logo.png` files (30 files total) directly from the new `assets/*.png`, preserving each file's exact dimensions.
- Updated `android/app/src/main/res/values/colors.xml`: `splashscreen_background` and `iconBackground` → `#FFF8F5`, `colorPrimary` → `#C43D60` (also added `primaryColor: '#C43D60'` to `app.config.ts`).

### UI & Vector Icon Overhaul
- Added `src/components/Icons.tsx` (`react-native-svg`) with `ArshMark`, `HeartIcon`, `MicIcon`, `CameraIcon`, `HomeIcon`, `VaultIcon`, `SettingsIcon`, `ChevronUpIcon`, `ChevronDownIcon`, `PlayIcon`, `StopIcon`, `StarIcon`, `MoonIcon`, and `ShuffleIcon`.
- Upgraded `SurfaceCard.tsx` and `PillButton.tsx` with soft rose-tinted shadows and proper `colors.onAccent` primary button foreground.
- Upgraded `App.tsx` (glowing `ArshMark` loading screen, SVG-icon bottom tab bar with soft rose active pill, fixed Bedside Dim `StatusBar` polarity).
- Upgraded `HomeScreen.tsx` (paired-name header with filled `HeartIcon` and `ArshMark`, layered halo raspberry-rose record orb with `MicIcon`, circular SVG `CameraIcon` Moments button).
- Upgraded `OrbHome.tsx` (replaced ASCII/unicode arrows & nav glyphs with SVG icons, added `ArshMark` inside orb core, removed unused `chevron` style, guarded `openMoment` pull-up while `photoInstants` is `false`, smoothed threshold scale transitions with `Animated.spring`, added low-mic-level metering warning).
- Upgraded `PairingScreen.tsx` (centered `ArshMark` hero, trust line *"Private & encrypted between your two phones · No cloud storage"*, 3-step pairing hint, `Share Invite Link` button via native `Share.share`, pill buttons, framed QR & 6-digit safety code cards, fixed Bedside Dim `StatusBar`).
- Upgraded `VaultScreen.tsx` and `MediaVaultPanel.tsx` (collapsed Sleep Audio Queue behind a `Sleep` pill next to `Smart shuffle`, replaced all `▶`/`■`/`★`/`☆` unicode glyphs with SVG icons, warm centered empty-state card with `ArshMark`).

### Contrast, Real-World UX & Settings Cleanup
- Fixed secondary/danger button contrast bugs in `PairingScreen.tsx`, `VaultScreen.tsx`, `SettingsScreen.tsx`, and `MediaVaultPanel.tsx` (`colors.onAccent` on primary/danger fills, `colors.textPrimary` + border on secondary fills).
- Added mic permission denial recovery (`Linking.openSettings()` when `canAskAgain === false`), friendlier `<0.5s` toast, actionable low-storage banner, and clearer P2P status copy (`Waiting for <Partner>` / `Waiting for partner`).
- Added monthly `.arshbak` backup reminder, password-manager no-reset hint, and Samsung/Xiaomi/OnePlus Unrestricted battery tip in `SettingsScreen.tsx`.
- Tucked **Mix presets** and **Deletion ledger (tombstones)** into a collapsed **Advanced** card at the bottom of `SettingsScreen.tsx` (`Home style` toggle remains on the first page of Settings).

### Pre-Publish Audit Snapshot (open release-ops items)
- `npm run typecheck`: 0 errors.
- `npm test`: **19/19 suites passed (206/206 tests)**.
- Confirmed `allowBackup="false"`, zero `usesCleartextTraffic`, zero hardcoded secrets, zero insecure `http://` URLs, zero dead/no-op buttons, zero `TODO`/`FIXME`/`console.log(`.
- **Still open before Play Store upload:**
  1. Switch `release` signing in `android/app/build.gradle` from `signingConfigs.debug` to the real Play upload keystore.
  2. Set `EXPO_PUBLIC_WORKER_URL` to production (fallback in `src/config.ts` currently points to `arsh-control-plane-staging`).
  3. Confirm debug-only manifests (`src/debug` / `src/debugOptimized`, which declare `SYSTEM_ALERT_WINDOW`) are excluded from the release AAB.
  4. Complete two-phone physical Android smoke test (Wi-Fi + mobile data, pairing, offline delivery, backup/restore).

### Final Audit & Contrast Polish Pass (2026-12-24)
- **Orb Home mic recovery & metering:** Added `canAskAgain === false` **`Open Settings`** recovery action to Orb Home toast and gated `"Mic level is very low"` behind `elapsedMs >= 700 && recorderState.metering != null && recorderState.metering < -55`.
- **Vault consistency:** Fixed Sleep panel `accessibilityState` (`expanded: sleepExpanded || sleepQueueActive`, toggle disabled while active) and Play All icon polarity (`StopIcon` when active, `ShuffleIcon` for Smart shuffle, `PlayIcon` otherwise).
- **Copy precision:** Refined Pairing/Settings wording to *"Your clips stay on your phones · No cloud storage of your clips"*.
- **WCAG AA contrast:** Darkened Sunlit Rose Cream `accent` (`#E05A7A` → `#C43D60`, **5.02:1** with white) and `danger` (`#D45D5D` → `#B83B3B`, **5.63:1** with white) in `src/theme/tokens.ts`.
- **Adaptive icon safe zone:** Scaled `android-icon-foreground.png` and `android-icon-monochrome.png` cleanly inside the 66% safe zone (`bbox (279, 333, 745, 755)` in `1024×1024`) and re-synced the native mipmap `.webp` files.
- **Cleanup & tests:** Replaced remaining `›` unicode chevron in `SettingsScreen.tsx` with `ChevronRightIcon`, removed unused `Paths` imports and dead style rules, extracted/tested `src/utils/clips.ts` (`__tests__/clips.test.ts`), and added `primaryColor: '#C43D60'` to `app.config.ts`.
