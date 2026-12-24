# Phase 2 — keepsake UX & comfort playback (V1.1)

Status: **implemented locally behind feature flags (2026-12-24)**. On-device QA (see `device-release-gates.md`) is still pending; Phase 3 V1.2 media-vault code now exists behind `BRAND.features.mediaVault` (`docs/phase-3-media-vault.md`) but must not be enabled/released until Phase 1 + Phase 2 pass on-device QA.

All Phase 2 behavior is read-only ported from the archived prototype (`../archive/arsh-reference/`). The canonical app remains `arsh-monorepo/apps/mobile`; V1 crypto/identity/sync defaults are unchanged (wire protocol, `ARSH1` `.arshbak`, `com.sathvik.voicejar`, `arsh://pair`, solo-demo gate).

## Feature flags (`apps/mobile/src/branding/brand.config.ts`)

| Flag | Default | Effect |
| --- | --- | --- |
| `features.keepsakeV11` | `true` | Enables mood/time/lock metadata UI, smart shuffle, Sleep Audio Queue and Shake-to-Play |
| `features.sunlitRoseCreamTheme` | `true` | Allows switching from the V1 dark-green palette to Sunlit Rose Cream in Settings |
| `features.customFonts` | `true` | Loads bundled Fraunces + Plus Jakarta Sans (`assets/fonts/`) at runtime via `expo-font` |

V1 dark-green remains the persisted default (`preferences.themeMode = 'darkGreen'`).

## Palettes & typography (`src/theme/tokens.ts`, `ThemeProvider.tsx`)

- **Sunlit Rose Cream:** `#FFF8F5` bg, `#FFFFFF` surface, `#E05A7A` accent, `#F4A27E` peach/glow, `#E5B254` gold/warning, `#3B2329` primary text, `#7D5B63` secondary text. Tokens also include the reference blush/peach surfaces (`#FDECE6`, `#FAE2E6`).
- **Bedside Dim:** `#2D1C22` bg + `#F2B880` candle-peach accent; applied only while a Sleep Audio Queue session is active and `bedsideDim` is on.
- **Typography:** heading `Fraunces`, body `PlusJakartaSans` (36,120 B and 29,468 B TTF assets copied from the read-only archive).

## SQLite migration v2 (`src/storage/db.ts`)

`SCHEMA_VERSION = 2`; `MIGRATIONS` is ordered/forward-only and applied on top of `SCHEMA_SQL_V1` for both fresh installs and upgrades (`user_version=1` or legacy `0` v1 tables). `user_version > 2` still fails with `DB_SCHEMA_TOO_NEW`.

New columns on `clips` (all `NOT NULL` with defaults so v1 rows survive):

| Column | Definition |
| --- | --- |
| `mood_tag` | `TEXT NOT NULL DEFAULT 'BIG_KISS' CHECK (mood_tag IN ('GOODNIGHT','BIG_KISS','MISS_YOU','GIGGLES','MORNING','FOREVER'))` |
| `time_of_day_tag` | `TEXT NOT NULL DEFAULT 'Morning' CHECK (time_of_day_tag IN ('Morning','Afternoon','Evening','Late Night'))` |
| `is_clip_locked` | `INTEGER NOT NULL DEFAULT 0 CHECK (is_clip_locked IN (0,1))` |

New table `mix_presets` (`id`, `title` 1–64 chars, media/favorites/partner filters, `mood_filter_csv` ≤128 chars, `shuffle`, `photo_duration_sec` 1–30, `audio_pause_sec` 1–30, `created_at_ms`) with DB CRUD via `runtime.getMixPresets/createMixPreset/deleteMixPreset` and Settings UI.

Personal metadata (`mood_tag`, `is_clip_locked`, favorite/played counters) never bumps `manifest_gen` and never changes wire frames. Editing `time_of_day_tag` also updates `context_tag` and bumps manifest generation so the shared tag stays consistent.

## Metadata & time-of-day (`src/utils/keepsakeMeta.ts`)

- Mood allowlist/labels/emoji; default `BIG_KISS`; invalid input normalizes to default.
- `autoTimeOfDayTag`: 05–11 `Morning`, 12–16 `Afternoon`, 17–20 `Evening`, else `Late Night`. `contextTagForTime()` in `audio.ts` now uses this vocabulary (`Late Night` replaces `Night`; legacy `Night` values map to `Late Night`).

## Weighted smart shuffle (`src/utils/smartShuffle.ts`)

Sampling without replacement. Each remaining item's weight is base `1` + `3` favorite + `3` never played (`played_count === 0`), else `+2` when unplayed for ≥14 days. Injectable RNG/clock for deterministic tests. Used by Vault Smart Shuffle Play All, Sleep Audio Queue (also reshuffles each new pass) and Shake-to-Play.

## Shake-to-Play (`src/services/shakeToPlay.ts`, Vault sensor wiring)

- Foreground-only: gate requires `enabled`, `isForeground` (AppState active), `!isAppLocked`, acceleration > `2.45 g`, and a `4000 ms` cooldown since the last trigger. Backgrounded events reset the gate.
- Sensor values from `expo-sensors` Accelerometer are in g and are converted to m/s² (`* 9.80665`) before the shared gate math.
- Plays a weighted-shuffle pick from unlocked (`is_clip_locked = 0`) present favorites only; locked clips remain manually playable but are excluded from shake and labeled "Locked" in Vault.
- App lock state + enable toggle + cooldown behavior are unit-tested without native sensors.

## Sleep Audio Queue (`src/services/sleepQueue.ts`, `PlaybackController`)

- Weighted-shuffle queue of playable clips; loops by reshuffling a new pass at queue end.
- Configurable breathing pause gap `1–30 s` (default 2 s).
- Optional sleep timer (`Off/15/30/45/60 min`, clamped 0–180); at expiry volume reaches 0 and playback stops.
- 30 s gentle fade-out with quadratic envelope `(remaining / 30s)^2`, disabled if fade is off.
- Bedside Dim preference applies only while the queue is active (App passes `sleepActive` into `ThemeProvider`).
- Preferences persist in SecureStore under `arsh_playback_prefs_v1` (never in SQLite/manifest/backups), normalized/capped on every read.

## Backup compatibility (`src/backup/arshbak.ts`)

`BackupClip` gains optional `mood_tag`, `time_of_day_tag`, `is_clip_locked`, validated against the same allowlists when present. Older `.arshbak` files without these keys still restore and default to `BIG_KISS` / legacy-context-derived time-of-day / unlocked. ARSH1 crypto, KDF bounds (310k–2M, default 600k), password floor (10 chars), and ZIP rules are untouched.

## Verification

Local tests: `apps/mobile/__tests__/phase2.test.ts`, `db.test.ts`, `restore.test.ts`, `arshbak.test.ts`; totals are reported in `README.md`. Pending device QA: sensor event rates/threshold on physical Android, font rendering on release build, actual audio focus/background behavior for Sleep Audio Queue, live Bedside Dim/palette contrast, and v1→v2 migration on an installed app with real user data.
