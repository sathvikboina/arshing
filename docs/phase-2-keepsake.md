# Phase 2 — keepsake UX & comfort playback (V1.1)

Status: **implemented locally behind feature flags (2026-12-24)**. On-device QA (see `device-release-gates.md`) is still pending; Phase 3 V1.2 media-vault and Phase 3.1 Moments code exist behind `BRAND.features.mediaVault` / `BRAND.features.photoInstants` (`docs/phase-3-media-vault.md`, `docs/phase-3-1-photo-instants.md`) and must not be enabled/released for users until Phase 1 + Phase 2 + their own on-device QA passes.

Phase 2 behavior is ported read-only from the archived prototype (`../archive/arsh-reference/`). The canonical app remains `arsh-monorepo/apps/mobile`; frozen identity and V1 crypto/sync defaults are unchanged (`com.sathvik.voicejar`, `arsh://pair`, `allowBackup: false`, `arm64-v8a` only, wire protocol, `ARSH1` `.arshbak`, solo-demo gate).

## Feature flags (`apps/mobile/src/branding/brand.config.ts`)

| Flag | Default | Effect |
| --- | --- | --- |
| `features.keepsakeV11` | `true` | Enables mood/time/lock metadata UI, smart shuffle, Sleep Audio Queue and Shake-to-Play |
| `features.sunlitRoseCreamTheme` | `true` | Enables **Sunlit Rose Cream** as the default palette with a Settings toggle back to dark green |
| `features.customFonts` | `true` | Loads bundled Fraunces + Plus Jakarta Sans (`assets/fonts/`) at runtime via `expo-font` |
| `features.mediaVault` | `true` | Local media vault + ARSHK1 parcels; Moments camera entry also requires `features.photoInstants` (default `false`) |

**Sunlit Rose Cream is the persisted default** (`preferences.themeMode = 'sunlitRoseCream'`). Choosing dark green in Settings is preserved, and unknown persisted values normalize to Sunlit Rose Cream. **Bedside Dim** remains confined to active Sleep Audio Queue sessions. Phase 3.1 Moments adds further flags in `docs/phase-3-1-photo-instants.md`.

## Palettes & typography (`src/theme/tokens.ts`, `ThemeProvider.tsx`)

- **Sunlit Rose Cream (default):** `#FFF8F5` bg, `#FFFFFF` surface, `#C43D60` accent (5.02:1 with white), `#B83B3B` danger (5.63:1 with white), `#E5B254` gold/warning, `#3B2329` primary text, `#7D5B63` secondary text. Tokens also include the reference blush/peach surfaces (`#FDECE6`, `#FAE2E6`). Dark green remains available via the Settings palette toggle.
- **Bedside Dim:** `#2D1C22` bg + `#F2B880` candle-peach accent; applied only while a Sleep Audio Queue session is active and `bedsideDim` is on.
- **Typography:** heading `Fraunces`, body `PlusJakartaSans` (36,120 B and 29,468 B TTF assets copied from the read-only archive), loaded by default with custom fonts enabled.

## SQLite migration v2 (`src/storage/db.ts`)

The v2 keepsake migration remains an ordered/forward-only step applied on top of `SCHEMA_SQL_V1` for fresh installs and upgrades (`user_version=1` or legacy `0` v1 tables). The current schema is **v6**: v3 adds `media_items` (Phase 3), v4–v5 add Moment queue/mute state, and v6 adds `deleted_media_ids` (Phase 3.1). Databases newer than the supported `SCHEMA_VERSION` fail closed with `DB_SCHEMA_TOO_NEW`.

New columns on `clips` (all `NOT NULL` with defaults so v1 rows survive):

| Column | Definition |
| --- | --- |
| `mood_tag` | `TEXT NOT NULL DEFAULT 'BIG_KISS' CHECK (mood_tag IN ('GOODNIGHT','BIG_KISS','MISS_YOU','GIGGLES','MORNING','FOREVER'))` |
| `time_of_day_tag` | `TEXT NOT NULL DEFAULT 'Morning' CHECK (time_of_day_tag IN ('Morning','Afternoon','Evening','Late Night'))` |
| `is_clip_locked` | `INTEGER NOT NULL DEFAULT 0 CHECK (is_clip_locked IN (0,1))` |

New table `mix_presets` (`id`, `title` 1–64 chars, media/favorites/partner filters, `mood_filter_csv` ≤128 chars, `shuffle`, `photo_duration_sec` 1–30, `audio_pause_sec` 1–30, `created_at_ms`) with DB CRUD via `runtime.getMixPresets/createMixPreset/deleteMixPreset`; it remains for persisted metadata/backup compatibility. Playback UI uses favorites-first **Play All** rather than a separate Custom Mix Builder screen.

Personal metadata (`mood_tag`, `is_clip_locked`, favorite/played counters) never bumps `manifest_gen` and never changes wire frames. Editing `time_of_day_tag` also updates `context_tag` and bumps manifest generation so the shared tag stays consistent.

## Metadata & time-of-day (`src/utils/keepsakeMeta.ts`)

- Mood allowlist/labels/emoji; default `BIG_KISS`; invalid input normalizes to default.
- `autoTimeOfDayTag`: 05–11 `Morning`, 12–16 `Afternoon`, 17–20 `Evening`, else `Late Night`. `contextTagForTime()` in `audio.ts` now uses this vocabulary (`Late Night` replaces `Night`; legacy `Night` values map to `Late Night`).

## Weighted smart shuffle & favorites-first Play All (`src/utils/smartShuffle.ts`)

Sampling without replacement. Each remaining item's weight is base `1` + `3` favorite + `3` never played (`played_count === 0`), else `+2` when unplayed for ≥14 days. Injectable RNG/clock for deterministic tests. Sleep Audio Queue (also reshuffles each new pass) and Shake-to-Play use weighted smart shuffle.

**`Play All` on Home and Vault uses `favoritesFirstShuffle`:** locked Kisses are excluded, unlocked favorites are partitioned ahead of non-favorites, and each group is lightly shuffled with the same weighted sampler. Sleep Audio Queue ordering/fade behavior is unchanged.

## Shake-to-Play (`src/services/shakeToPlay.ts`, Home/Vault sensor wiring)

- Foreground-only: gate requires `enabled`, `isForeground` (AppState active), `!isAppLocked`, not while the Moments camera is open, and not while Orb Home is dragging/recording; acceleration > `2.45 g`, with a `4000 ms` cooldown since the last trigger. Backgrounded events reset the gate.
- Sensor values from `expo-sensors` Accelerometer are in g and are converted to m/s² (`* 9.80665`) before the shared gate math.
- Plays a weighted-shuffle pick from unlocked (`is_clip_locked = 0`) present favorites only; locked clips remain manually playable but are excluded from shake and labeled "Locked" in Vault.
- Accepted shake fires a light haptic and shows a 2.5 s `Playing a favorite kiss` toast with sender/time-of-day context.
- App lock state + enable toggle + cooldown/camera/Orb exclusion behavior are unit-tested without native sensors.

## Sleep Audio Queue (`src/services/sleepQueue.ts`, `PlaybackController`)

- Weighted-shuffle queue of playable clips; loops by reshuffling a new pass at queue end.
- Configurable breathing pause gap `1–30 s` (default 2 s).
- Optional sleep timer (`Off/15/30/45/60 min`, clamped 0–180); at expiry volume reaches 0 and playback stops.
- 30 s gentle fade-out with quadratic envelope `(remaining / 30s)^2`, disabled if fade is off.
- Bedside Dim preference applies only while the queue is active (App passes `sleepActive` into `ThemeProvider`) and is never applied to normal Home/Vault browsing.
- Preferences persist in SecureStore under `arsh_playback_prefs_v1` (never in SQLite/manifest/backups), normalized/capped on every read: palette, Shake-to-Play, app lock, sleep gap/timer/fade/Bedside Dim, camera mute choice, Gentle haptics, and Home style (`classic`/`orb`, default `classic`).

## Warm polish & Home style

- Warm copy/empty states, friendly `Just now` / `Today, …` / `Yesterday` timestamps, quiet sync labels/retry-on-failure, persisted Gentle haptics toggle, and foreground arrival success haptic batching.
- **Home style**: Settings toggle **Classic** / **Orb** (persisted, default Classic). Orb Home uses a breathing animated Orb: pull down ≥64 px records a Kiss, pull up ≥64 px opens the Moments camera sheet, spring back/returning inside 24 px cancels a Kiss recording, and a quick tap bounces the Orb and shows the 2.5 s gesture hint.

## Backup compatibility (`src/backup/arshbak.ts`)

`BackupClip` gains optional `mood_tag`, `time_of_day_tag`, `is_clip_locked`, validated against the same allowlists when present. Older `.arshbak` files without these keys still restore and default to `BIG_KISS` / legacy-context-derived time-of-day / unlocked. ARSH1 crypto, KDF bounds (310k–2M, default 600k), password floor (10 chars), and ZIP rules are untouched.

## Verification

Local tests: `apps/mobile/__tests__/phase2.test.ts`, `phase5-warm.test.ts`, `playAllFavorites.test.ts`, `orbHome.test.ts`, `db.test.ts`, `restore.test.ts`, `arshbak.test.ts`. Latest full run (2026-12-24): mobile **209/209** in **20 suites**, worker **32/32**, worker + mobile `tsc --noEmit` pass; totals are also recorded in `README.md`. Pending device QA: sensor event rates/threshold/toast on physical Android, font rendering on release build, actual audio focus/background behavior for Sleep Audio Queue, live Bedside Dim/Sunlit Rose Cream/dark-green contrast, real v1→v2 upgrade with existing data, and Orb Home drag/cancel/haptic feel.
