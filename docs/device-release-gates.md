# Phase 1 — physical-device & release gates

Status legend: **Blocked here** = cannot be executed in the Linux CI/agent environment (no Android device/SDK/accounts); **Open** = must be signed off before production rollout.

| Gate | Status | Evidence required |
| --- | --- | --- |
| Android API 36 filesystem spike (`expo-file-system` handle write/close/atomic rename+fsync, JSON journal durability, `.m4a` size, 256 KB DataChannel loop) | **Blocked here** | Physical API 36 device log + crash-kill loops (tests W/X) |
| `expo-secure-store` byte-cap spike for pending saga entries (`arsh_pending_*` ≤ 1,500 B chunks) | **Blocked here** | On-device read/write + reboot persistence trace |
| `expo-audio` `.m4a` encoding bounds (500–8,500 ms, ≤ 262,144 B) and recording meter | **Blocked here** | Device measurement on target Android build |
| `react-native-webrtc` transfer, TURN relay on Wi-Fi ↔ cellular and dual-carrier CGNAT (tests J/K) | **Blocked here** | Two physical phones on different carriers |
| Two-phone pairing, safety confirm, relink, backup/restore crash recovery (tests H/AL) | **Blocked here** | Two-device test log |
| Ephemeral TURN minting smoke test against Cloudflare Calls staging key | **Blocked here** | Worker 200 with short-lived credentials + expiry check; 429 after 20/hr/room |
| Cloudflare staging deploy + Supabase signaling smoke | **Blocked here** | `wrangler deploy --dry-run`, deploy log, realtime broadcast/presence check |
| Release AAB 16 KB ELF alignment (`zipalign -P 16` + `llvm-readelf` gate) | **Blocked here** (no Android SDK/NDK/JDK) | CI `android-16kb-gate.yml` artifact + `verify-16kb.sh` output |
| PBKDF2-HMAC-SHA256 600k timing benchmark on target device | **Blocked here** | `benchmarkPbkdf2()` device timing |
| Frozen identity (`com.sathvik.voicejar`, `arsh://pair`, support email, privacy URL) and solo-demo gate off by default | **Verified locally** | `apps/mobile/__tests__/branding.test.ts`; `brand.config.ts` is the single source |
| SQLite schema audit / migration guard | **Verified locally** (owner sign-off open) | `docs/phase-1-sqlite-schema-audit.md`, `apps/mobile/__tests__/db.test.ts` |
| Phase 2 keepsake logic (metadata, v1→v2 migration, shuffle, shake gate, sleep queue, prefs, backup compat) | **Verified locally** | `apps/mobile/__tests__/phase2.test.ts`, `db.test.ts`, `restore.test.ts` |
| Phase 2 on-device QA (accelerometer shake threshold/cooldown, background exclusion, app-lock pause, font rendering in release, Sleep Audio Queue audio focus/fade, palette + Bedside Dim contrast, v1→v2 upgrade with user data) | **Blocked here** | Physical Android device pass on release-like build |
| Phase 3 V1.2 logic (media path confinement, ARSHK1 parcel crypto/KDF/AAD, ZIP allowlist/bomb caps, SQLite v3 migration + constraints, two-phone parcel round-trips, partial-import rollback) | **Verified locally** | `apps/mobile/__tests__/phase3.test.ts`, `db.test.ts` |
| Phase 3 V1.2 on-device QA (system file picker/SAF folder export/video preview, real v2→v3 upgrade, 600k PBKDF2 parcel timing, near-cap media files, two-phone parcel transfer) | **Blocked here** | Physical Android device pass after Phase 1+2 QA; keep V1.2 gated until signed off |

## Notes

- Solo Demo Mode requires `EXPO_PUBLIC_ENABLE_SOLO_DEMO=true` at build time. Release builds default to disabled; use a separate Play App Access build if reviewers need the offline demo.
- Worker production secrets: `TURN_KEY_ID`, `TURN_API_TOKEN` (Cloudflare Calls ephemeral minting), optional `EXPO_ACCESS_TOKEN`. `TURN_USERNAME`/`TURN_PASSWORD` static ExpressTURN secrets are retired.
