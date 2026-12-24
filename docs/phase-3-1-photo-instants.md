# Phase 3.1 — Moments (optional, default-off)

Phase 3.1 adds in-app **Moments** capture and direct partner delivery. User-facing vocabulary is intentionally two concepts: **Kisses** are voice/audio keepsakes, while **Moments** are private photos and short (muted or unmuted) videos. A Moment is captured with one shutter (tap = photo, hold = short video), queued immediately, and delivered directly over the paired encrypted WebRTC channel after a 3-second Undo grace window. Delivered Moments remain permanently in both phone vaults (never view-once). All other media keeps the Phase 3 local-only + explicit `.arsh` parcel model.

## Feature flag

`BRAND.features.photoInstants = false` in `apps/mobile/src/branding/brand.config.ts` (default off). UI entry points require both `photoInstants` and `mediaVault` to be enabled. Enable only after Phase 1 + Phase 2 on-device QA and the Phase 3.1 device gates below pass.

No identity change: `com.sathvik.voicejar`, `arsh://pair`, `allowBackup: false`, and the ARSH1 `.arshbak` crypto floor remain untouched. `expo-camera` is configured with `recordAudioAndroid: true`; permission copy reads “Arsh uses the camera and microphone to capture and send private photos and videos to your partner.”

## Schema v5 (v4 queue + v5 mute)

Forward-only migrations on `media_items`:

- v4 adds `sync_state` (`local_only | queued | sending | delivered | failed`, default `local_only`), `sent_at`, `received_at`, `attempt_count`, `next_retry_at`, `last_error`, and index `idx_media_items_sync (sync_state, next_retry_at, created_at_ms)`.
- v5 adds `is_muted INTEGER NOT NULL DEFAULT 0 CHECK (is_muted IN (0, 1))` so video Moments retain their muted/unmuted state.

Existing `direction` (`sent | received`), filename, size, note, mood/time, favorite/lock constraints are preserved. Existing rows upgrade to `local_only`/`is_muted = 0`. `resetSendingToQueued()` returns in-flight photo/video rows to `queued` during cooperative teardown/backgrounding. Queued Moment rows carry `next_retry_at = now + 3000 ms` so any incidental `pumpOutbound()` or channel-open event cannot dispatch before the Undo window expires (including across a restart).

## Capture pipelines

### Photos (`services/photoCapture.ts`)

1. `expo-camera` `takePictureAsync` returns a raw cache file (tap shutter, no review screen, no “Save to Vault” choice).
2. `expo-image-manipulator` decodes with `maxWidth/maxHeight = 1440` (downsampled during decode) and re-encodes JPEG at `0.82`, stripping EXIF/GPS metadata.
3. Bytes are validated as canonical JPEG (`FF D8 FF`) within the **8 MiB** instant cap.
4. Raw camera cache is always deleted in `finally`; the normalized cache preview is deleted after bytes are queued.

### Short videos (`services/videoCapture.ts`)

1. Long press starts `recordAsync({ maxDuration: 30 })` at standard 720p (`videoQuality="720p"`), with a circular progress ring and a brief haptic tick.
2. Release calls `stopRecording()`. Clips shorter than **1.0 s** are silently discarded and their cache file deleted.
3. Valid clips must be MP4 (`ftyp` magic at offset 4), 1.0–30.0 s, and ≤ **50 MiB** (existing vault cap). SHA-256 is computed and the mute flag is preserved.
4. The temporary recording is always deleted in `finally` on success and failure. Accepted bytes are atomically saved as `arsh/kisses/kiss_<uuidv4>.mp4` with `sync_state = 'queued'`.

## Wire + transfer

- `CLIP_META` gains optional `item_kind: 'photo_instant' | 'video_instant'` plus `moodTag`; video frames also carry `isMuted`. Photo frames require `durationMs === 0`, JPEG size `1..8 MiB`; video frames require integer duration `1,000..30,000 ms`, size `1..50 MiB`, valid SHA-256, mood tag, time-of-day context tag, and boolean/absent `isMuted`. Legacy audio frames omit `item_kind` and keep all existing validation.
- Both Moment kinds reuse the exact `MAX_AUDIO_CHUNK_BYTES = 16_384` binary framing and `CLIP_END`/ACK/NACK flow. No new wire frame types.
- Sender queue drains on channel open / `pumpOutbound()`; audio live clips keep priority, then queued Moments (photo/video), then audio resync.
- Receiver validates size, RAM SHA-256, and magic (JPEG for photos, MP4 `ftyp` for videos) before writing `<id>-<nonce>.part`; writes to `tmp/transfers`, verifies disk size/hash, atomically moves to `arsh/kisses/kiss_<uuid>.jpg|mp4`, commits `media_items` (`direction: 'received'`, `sync_state: 'delivered'`), then ACKs. Failures clean up `.part` and the uncommitted media file.
- Duplicate delivery with the same id/checksum is ACKed without re-downloading and preserves receiver note/favorite/lock edits. Conflicting id reuse is NACKed `ID_CONFLICT`.
- Retry/backoff uses the same 5 s → 15 s → 45 s → 120 s ladder (max 5 attempts); `STORAGE_FULL` uses a 120 s pause without consuming an attempt. The media list shows Retry send only when a sent Moment is `failed`.
- Moments never touch `clips`, WebRTC/DO manifest sync, `manifest_gen`, `.arshbak`, or `.arsh` parcel rules.

## UI + lifecycle

- Full-screen `PhotoInstantSheet` is a unified **Moments** camera: single shutter (tap = photo, hold = video with progress ring), front/back flip, flash `off`/`on`/`auto` with a soft white overlay for front camera + flash enabled, mic mute toggle defaulting to unmuted and persisting the last choice, permission request/settings states, and AppState-aware camera unmount. If camera is granted but microphone is denied, photos and muted videos still work and a non-blocking hint is shown.
- After capture/release a compact **Moment sent** toast shows **Undo** for 3000 ms. Undo cancels the delayed P2P dispatch and deletes the local file + `media_items` row cleanly.
- Starting a video recording first pauses active voice/Sleep Audio Queue playback via a registered playback interrupt. AppState backgrounding calls `stopRecording()` before unmounting `<CameraView>`. Shake-to-Play is disabled while the camera sheet is open.
- User-facing labels: Home/Vault entry **Moments**, Vault tabs **Kisses** / **Moments**, single delete copy **Delete** (`Delete this moment?`, delete-for-both), received badge `Moments · N new`, push notification `New moment from [Name]`.
- Media list shows Queued / Sending / Delivered / Not delivered / Received plus a Muted badge for muted videos; notes, mood, time-of-day, favorite, and lock remain editable post-hoc in Vault.
- Received Moments increment `unseenMediaCount`; opening the Vault Moments section clears it.

## Local verification (2026-12-24)

- `apps/mobile/__tests__/phase4.test.ts`: **21 tests** covering v3→v5 migration/constraints, photo normalization/cleanup, JPEG-only/8 MiB validation, queued storage, protocol validation, offline→online delivery, duplicate skip, checksum/magic rejection, tampered-chunk retry, photo tap + Undo row/file cleanup, 3-second delayed dispatch and persisted `next_retry_at` grace gate, video `< 1.0 s` silent discard, valid video mute state/duration/SHA/temp cleanup, non-MP4/over-30 s/over-50 MiB rejection, `video_instant` multi-chunk delivery + duplicate preservation + atomic commit-before-ACK, and camera-granted/mic-denied fallback.
- Full mobile suite: **172/172 pass in 15 suites**; worker **32/32**; worker + mobile `tsc --noEmit` pass.
- `expo config --type public` loads Arsh / `arsh` / `com.sathvik.voicejar` with `allowBackup: false`, `recordAudioAndroid: true`, and photos+videos permission copy.

## Device QA gates (blocked here — no Android SDK/device)

- Camera/mic permission matrix (undetermined, denied → Android Settings, granted camera + denied mic fallback), front/back flip, flash off/on/auto, front-camera soft flash overlay, and repeated open/close/background cycles (no camera-lock leak).
- Real-capture orientation/EXIF stripping/size on 48–200 MP photos, and video orientation/EXIF/720p/MP4 output on front and back cameras.
- Muted vs unmuted video playback/transfer, last mic choice persistence, and audio focus (active voice note / Sleep Audio Queue pauses when video recording starts).
- Undo window on device: cancel dispatch + local file/row cleanup within 3 s, send after expiry, and background/kill during the window.
- System low-storage path, app background mid-Moment-transfer (including AppState `stopRecording()` before camera unmount), process kill recovery/temp cleanup.
- Two physical phones: offline queue → reconnect delivery, multi-chunk 1–50 MiB video, duplicate resend preserving receiver edits, failed delivery retry-only-when-failed.
- Gallery/vault UI on release build, Kisses/Moments tabs, unseen badge/notification copy, and release AAB 16 KB alignment with `expo-image-manipulator` and `expo-camera` native modules.
