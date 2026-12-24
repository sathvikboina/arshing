# Phase 1 — SQLite schema audit & sign-off (v1)

Status: **engineering audit complete (2026-12-24)**. Product/spec-owner confirmation of the reconstructed columns below is still required before the first Play upload. The frozen V1 PDF (`arshv1.pdf`) truncates table 2 after `clips.created_at` and omits tables 3–4; the schema is intentionally stable and forward-only migrations are now enforced in `apps/mobile/src/storage/db.ts`. The current schema is **v6**: the v1 audit below is unchanged, while later forward migrations add Phase 2 metadata (`v2`), the media vault (`v3`), Moments queue/mute state (`v4`–`v5`), and Moment delete tombstones (`v6`).

## Source of truth

- Spec §3.2: pragmas (`journal_mode=WAL`, `foreign_keys=ON`, `user_version`) and full DDL for `couple_profile`, plus `clips` through `created_at`.
- `apps/mobile/src/storage/db.ts`: `SCHEMA_SQL_V1` (base DDL), `MIGRATIONS`, `initSchema()`; `SCHEMA_VERSION` is now `6` (v2 keepsake, v3 `media_items`, v4–v5 Moment queue/mute, v6 `deleted_media_ids`).
- `apps/mobile/__tests__/db.test.ts`: schema/column, pragma, constraint, idempotency, legacy-adoption and future-version rejection tests.

## Column-by-column audit

### `couple_profile` — verbatim from spec §3.2

All 14 columns, types, defaults and CHECK constraints match the PDF DDL character-for-character. No additions in v1.

### `clips` prefix — verbatim from spec §3.2

`id`, `direction`, `audio_state`, `local_uri`, `file_size_bytes`, `duration_ms`, `checksum_sha256`, `context_tag`, `memory_note`, `transfer_state`, `attempt_count`, `next_retry_at`, `last_error`, `created_at` match the PDF DDL.

### `clips` tail — RECONSTRUCTED (PDF page 5 truncates after `created_at`)

| Column | Definition | Evidence / rationale | Decision |
| --- | --- | --- | --- |
| `delivered_at` | `INTEGER` (nullable) | §7.3 step 16: sender sets `transfer_state='delivered'` and `delivered_at`; §8.1 lists `deliveredAt` as shared metadata; §8.3 merges nullable timestamps | Accepted |
| `received_at` | `INTEGER` (nullable) | §8.1 lists `receivedAt` as shared metadata; §8.3 keeps `delivered_at`/`received_at` merge semantics | Accepted |
| `is_favorite` | `INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0,1))` | §7.4/§8.1: device-local personal metadata, never transmitted, preserved on repair/reclaim | Accepted |
| `played_count` | `INTEGER NOT NULL DEFAULT 0 CHECK (played_count >= 0)` | §8.1: device-local personal metadata, preserved on repair | Accepted |
| `last_played_at` | `INTEGER` (nullable) | §8.1: device-local personal metadata, never transmitted | Accepted |

`local_uri` is stored relative as `arsh/vault/<uuid>.m4a`, matching the spec comment; the live filesystem adapter confines all access to the app-private root.

### `deleted_clip_ids` — RECONSTRUCTED table 3

| Column | Definition | Evidence / rationale | Decision |
| --- | --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | §7.4 step 1 and §8.3 require directional tombstone lookups by clip ID | Accepted |
| `deleted_at` | `INTEGER NOT NULL` | §8.4 tombstone retention/compaction and §17.1 backup ledger need deletion time; `tombstone_gen` is a monotonic counter, not a timestamp | Accepted |

Semantics: tombstones block resurrection of deleted clip IDs (§7.4, §8.3). A single **`Delete`** action is delete-for-both: `deleteClipLocally` inserts the tombstone, bumps `manifest_gen`/`tombstone_gen` in one exclusive transaction, and emits `DELETE_CLIP` when the verified channel is open; offline tombstones are flushed on the next verified reconnect. Receivers delete their local copy, record the tombstone, and ACK; late/duplicate chunks and commits for tombstoned IDs are rejected.

### `deleted_media_ids` — v6 (Moments delete-for-both)

| Column | Definition | Evidence / rationale | Decision |
| --- | --- | --- | --- |
| `id` | `TEXT PRIMARY KEY` | Moment IDs are UUIDv4 across sender/receiver; tombstone lookup blocks delayed/duplicate Moment chunks | Accepted |
| `deleted_at` | `INTEGER NOT NULL` | Deletion time carried by `DELETE_MOMENT` and persisted for offline flush | Accepted |

Semantics: mirrors `deleted_clip_ids` for `media_items`. **Delete** removes the local Moment file/row, records the tombstone, and sends `DELETE_MOMENT` or queues it while offline for flush on the next verified reconnect. The 3 s Undo grace cancels a just-queued send locally before dispatch and does not create a tombstone.

### `seen_nonces` — RECONSTRUCTED table 4

| Column | Definition | Evidence / rationale | Decision |
| --- | --- | --- | --- |
| `nonce` | `TEXT PRIMARY KEY` | §9.2 signaling replay protection: nonces are remembered only after MAC verification | Accepted |
| `seen_at` | `INTEGER NOT NULL` | §9.1 lifecycle step 4 prunes `seen_nonces` by age (10-minute window) on cold start | Accepted |

## Schema invariants

- `PRAGMA user_version` tracks the schema (`SCHEMA_VERSION = 6`); migration code is forward-only and ordered (`MIGRATIONS` contains v2–v6). The base v1 audit below is unchanged.
- Fresh installs run `SCHEMA_SQL_V1`, then all `MIGRATIONS` (`version > 1`), converging on the same schema as upgraded installs.
- Phase 3/3.1 additions: `media_items` (v3), Moment `sync_state` queue/retry columns (v4), `is_muted` (v5), and `deleted_media_ids` (v6). `clips` audio schema and storage paths remain unchanged.
- Opening a database whose `user_version` exceeds the app's supported version throws `DB_SCHEMA_TOO_NEW` rather than risking corruption.
- `journal_mode=WAL` and `foreign_keys=ON` are applied on every open.
- All writes that mutate multiple rows (clip commit/delete, restore metadata, tombstone changes, manifest generation bumps) use exclusive SQLite transactions.

## Verification

Covered by `apps/mobile/__tests__/db.test.ts` (run via `npm --prefix apps/mobile test`). Existing Phase 2/3 suites additionally exercise the CHECK bounds and transactional behavior through the real `node:sqlite` shim.

## Open sign-off

- [ ] Product/spec owner confirms reconstructed `clips` tail columns and tables 3–4 (or supplies untruncated original DDL for a follow-up migration).
- [ ] Device/API 36 integrity test for WAL + crash consistency remains a Phase 1 hardware gate (see `device-release-gates.md`).
