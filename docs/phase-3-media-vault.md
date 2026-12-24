# Phase 3 V1.2 — local media vault & keepsake parcels

Status: **implemented locally behind `BRAND.features.mediaVault`**. Phase 3 is optional and remains gated on Phase 1 + Phase 2 on-device QA (see `device-release-gates.md`). Imported media and sealed parcels never enter the V1 WebRTC/SQLite manifest sync, the `.arshbak` audio backup, or the wire protocol. Camera-captured **Moments** (Phase 3.1, behind `BRAND.features.photoInstants = false`) are the explicit P2P exception documented in `docs/phase-3-1-photo-instants.md`.

## Feature flag

`apps/mobile/src/branding/brand.config.ts`:

| Flag | Default | Effect |
| --- | --- | --- |
| `features.mediaVault` | `true` | Adds the Vault **Moments** section and `ARSHK1` `.arsh` parcel export/import; camera capture also requires `features.photoInstants` (default `false`) |

Renames still never touch `com.sathvik.voicejar`, `arsh://pair`, `ARSH1` `.arshbak`, Keystore keys, or SQLite identity. `manifest_gen` is never bumped by media operations.

## Storage & schema (`src/storage/db.ts`, `src/storage/fs.ts`)

- `media_items` is added by the v3 forward-only migration; later v4–v6 migrations add Moment queue/retry state, `is_muted`, and `deleted_media_ids`. The current schema is **v6**; fresh, older-version, and legacy `user_version=0` databases converge forward-only, and databases newer than `SCHEMA_VERSION` fail closed with `DB_SCHEMA_TOO_NEW`.
- `media_items` columns: `id` (UUID v4), `media_type` (`photo`/`video`), `direction` (`sent`/`received`), unique `file_name`, `file_size_bytes` 1–52,428,800, `checksum_sha256` (64 hex), `duration_ms` 0–3,600,000, `note` ≤120, `mood_tag`, `time_of_day_tag`, `is_favorite`, `is_clip_locked`, `created_at_ms`, `imported_at_ms`.
- Files live only under app-private `arsh/kisses/` with canonical names `kiss_<uuidv4>.<ext>` (`jpg`, `png`, `webp`, `mp4`, `webm`; camera-captured Moments use `.jpg` or `.mp4`). No path is ever taken from user input: relative parcel paths must match `^kisses/kiss_<uuidv4>\.(jpg|png|webp|mp4|webm)$` exactly (lowercase, no traversal, backslashes, NULs, extra segments, or `.jpeg` on disk).
- Local import sniffs magic bytes (JPEG/PNG/WebP/MP4/WebM), rejects declared filename/MIME disagreements, enforces the 50 MiB file cap, and cleans up the written blob if SQLite insertion fails.
- `deleteMediaItem` performs unified **delete for both** for a Moment: it removes local metadata, deletes the local blob, records a `deleted_media_ids` tombstone, and queues/sends `DELETE_MOMENT` (flushed on verified reconnect while offline). `clearLocalJar` clears `kisses/` and `media_items` alongside audio data and keeps pairing.

## Media vault service (`src/services/mediaVault.ts`, runtime actions)

- Runtime additions: `mediaVersion` snapshot revision, `getMediaItems`, `importLocalMedia`, `updateMediaItem`, `deleteMediaItem` (unified delete-for-both), `getMediaStorageBytes`, `exportMediaParcel`, `importMediaParcel`.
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

- Vault has **Kisses** / **Moments** section tabs. Switching to Moments stops the Shake-to-Play sensor effect and avoids nested list issues.
- Moments panel supports system file picker multi-import, RN `Image` previews, device preview handoff for videos, note/mood/time editing, favorite/lock toggles, single **Delete** confirmation (delete-for-both copy: “This deletes it for both of you. It cannot be undone.”), per-item "Seal kiss", full-vault seal to a chosen directory, and "Open parcel" import with clear error mapping for bad password/tamper/unsafe entries/limits. Settings exposes these parcel/backup tools inside the compact **Export / Backup** row rather than a bulky storage-health block.
- Export uses a synchronous 600k PBKDF2 call after a paint yield; expect a noticeable pause on low-end devices (on-device timing is a release gate).

## Verification

`apps/mobile/__tests__/phase3.test.ts` (path confinement, magic sniffing/size caps, local import/delete/clear, ARSHK1 header AAD tamper/KDF downgrade/password floor/header bounds, ZIP traversal/symlink/unreferenced/missing/spoof/checksum/size/duplicate/caps, full/single two-phone round-trips, duplicate skip, wrong-password cleanliness, partial-import rollback) plus `db.test.ts` (v2→v6 migrations, `media_items` CHECK constraints) and `phase4.test.ts`/`transfer.test.ts` (Moments transfer + delete-for-both). Latest full run: mobile **206/206** in **19 suites**, worker **32/32**, worker + mobile `tsc --noEmit` pass; totals are also reported in `README.md`.

Pending device QA: system file picker/folder export/preview on Android release build, SAF write behavior, real v2→v3 upgrade with existing data, 600k PBKDF2 parcel timing, near-cap large media files, and two-phone parcel transfer.
