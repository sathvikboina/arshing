# Phase 3 V1.2 — local media vault & keepsake parcels

Status: **implemented locally behind `BRAND.features.mediaVault`**. Phase 3 is optional and remains gated on Phase 1 + Phase 2 on-device QA (see `device-release-gates.md`). Media never enters the V1 WebRTC/SQLite manifest sync, the `.arshbak` audio backup, or the wire protocol.

## Feature flag

`apps/mobile/src/branding/brand.config.ts`:

| Flag | Default | Effect |
| --- | --- | --- |
| `features.mediaVault` | `true` | Adds the Vault "Photos & videos" section and `.arsh` parcel export/import |

Renames still never touch `com.sathvik.voicejar`, `arsh://pair`, `ARSH1` `.arshbak`, Keystore keys, or SQLite identity. `manifest_gen` is never bumped by media operations.

## Storage & schema (`src/storage/db.ts`, `src/storage/fs.ts`)

- `SCHEMA_VERSION = 3`; `media_items` is added by the append-only migration list. Fresh, `v1`, `v2`, and legacy `user_version=0` databases converge on v3; `user_version > 3` fails closed with `DB_SCHEMA_TOO_NEW`.
- `media_items` columns: `id` (UUID v4), `media_type` (`photo`/`video`), `direction` (`sent`/`received`), unique `file_name`, `file_size_bytes` 1–52,428,800, `checksum_sha256` (64 hex), `duration_ms` 0–3,600,000, `note` ≤120, `mood_tag`, `time_of_day_tag`, `is_favorite`, `is_clip_locked`, `created_at_ms`, `imported_at_ms`.
- Files live only under app-private `arsh/kisses/` with canonical names `kiss_<uuidv4>.<ext>` (`jpg`, `png`, `webp`, `mp4`, `webm`). No path is ever taken from user input: relative parcel paths must match `^kisses/kiss_<uuidv4>\.(jpg|png|webp|mp4|webm)$` exactly (lowercase, no traversal, backslashes, NULs, extra segments, or `.jpeg` on disk).
- Local import sniffs magic bytes (JPEG/PNG/WebP/MP4/WebM), rejects declared filename/MIME disagreements, enforces the 50 MiB file cap, and cleans up the written blob if SQLite insertion fails.
- `deleteMediaItem` deletes metadata then best-effort unlinks the validated blob. `clearLocalJar` clears `kisses/` and `media_items` alongside audio data and keeps pairing.

## Media vault service (`src/services/mediaVault.ts`, runtime actions)

- Runtime additions: `mediaVersion` snapshot revision, `getMediaItems`, `importLocalMedia`, `updateMediaItem`, `deleteMediaItem`, `getMediaStorageBytes`, `exportMediaParcel`, `importMediaParcel`.
- Personal metadata updates (note, mood, time-of-day, favorite, lock) never touch `manifest_gen` and are local-only.
- Import is all-or-nothing for media: rows/blobs created earlier in a parcel are rolled back if a later item fails, and the partial current blob is removed. Existing media UUIDs are skipped; identical mix presets are also deduplicated. Single-kiss parcels convert the item to `received`.

## ARSHK1 `.arsh` parcel (`src/backup/parcel.ts`)

Binary layout: `[ "ARSHK1" (6 B) ][ headerLen BE (4 B) ][ header JSON ][ AES-256-GCM ciphertext ][ 16 B tag ]`. Magic + length + header JSON are authenticated as GCM AAD; the header is size-bounded (4 KiB) and parsed/validated before key derivation.

Crypto floor (mirrors `ARSH1` `.arshbak`; deliberately stronger than the archived prototype which used 4-char passwords, 100k iterations, and unauthenticated headers):

- PBKDF2-HMAC-SHA256 default **600,000** iterations; accepted reader range **310,000–2,000,000**; out-of-range values fail with `UNSUPPORTED_KDF_PARAMS` before decryption.
- AES-256-GCM with 32-byte salt and 12-byte IV; minimum **10-character** password for create and open.
- ZIP allowlist: only `manifest.json` and `kisses/kiss_<uuidv4>.<ext>` entries. Encrypted entries, non-regular/symlink entries, unsupported compression methods, ZIP64, duplicate names/ids, traversal/unknown paths, unreferenced files, and header/manifest count/kind mismatches are rejected.
- Caps: 500 ZIP entries (manifest + up to 499 items), 2 MiB manifest, 50 MiB per media entry, 250 MiB total media, streaming decompression cap `min(250 MiB, freeDisk - 50 MiB)`. Entry sizes are checked both in the central directory and during bounded streaming inflation.
- Manifest validates every field against allowlists, requires canonical `entryName`/`fileName` derived from the UUID + extension, verifies magic-byte type agreement, byte length, and SHA-256 checksum before any import writes.
- Parcels include media metadata and (for `FULL_VAULT`) mix presets; `.arsh` exports never include audio clips or backup ledgers.

## UI (`src/screens/VaultScreen.tsx`, `src/screens/MediaVaultPanel.tsx`)

- Vault has "Voice jar" / "Photos & videos" section tabs. Switching to media stops the Shake-to-Play sensor effect and avoids nested list issues.
- Media panel supports system file picker multi-import, RN `Image` previews, device preview handoff for videos, note/mood/time editing, favorite/lock toggles, delete confirmation, per-item "Seal kiss", full-vault seal to a chosen directory, and "Open parcel" import with clear error mapping for bad password/tamper/unsafe entries/limits.
- Export uses a synchronous 600k PBKDF2 call after a paint yield; expect a noticeable pause on low-end devices (on-device timing is a release gate).

## Verification

`apps/mobile/__tests__/phase3.test.ts` (path confinement, magic sniffing/size caps, local import/delete/clear, ARSHK1 header AAD tamper/KDF downgrade/password floor/header bounds, ZIP traversal/symlink/unreferenced/missing/spoof/checksum/size/duplicate/caps, full/single two-phone round-trips, duplicate skip, wrong-password cleanliness, partial-import rollback) plus `db.test.ts` (v2→v3 migration, `media_items` CHECK constraints). Totals are reported in `README.md`.

Pending device QA: system file picker/folder export/preview on Android release build, SAF write behavior, real v2→v3 upgrade with existing data, 600k PBKDF2 parcel timing, near-cap large media files, and two-phone parcel transfer.
