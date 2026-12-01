# HomecoreOS-Access (Attendly) — Production-Readiness Pass

Branch: `arena/2a3da650-homecoreos` (from `44b8e0acc`)
Scope: 10 workstreams across firmware, Worker, and web, ending in this 14-item report.

---

## Final report (14 items)

### 1. Boot stack overflow fixed — `cards[128]` is now heap-allocated
`apply_bootstrap_locked` in `firmware/access/main/access_config_bridge.c` allocated
128 × 56 B ≈ 7 KiB on the main task's 8 KiB stack; the serial log showed the crash
immediately after `Restored offline authorisation cache from flash`. The buffer is
now `malloc`'d, and on allocation failure the **previous cache is kept** (never
replaced with an empty one) with an `ESP_LOGE`. The NVS format, the non-recursive
mutex discipline, and `hc_access_set_offline_cache` semantics are unchanged; the
buffer is freed right after the copy-out. `#include <stdlib.h>` added.

### 2. Stack + heap headroom logged at boot and cache restore
New `log_stack_and_heap(stage)` in `access_main.c` prints
`uxTaskGetStackHighWaterMark(NULL) × sizeof(StackType_t)` against
`CONFIG_ESP_MAIN_TASK_STACK_SIZE` plus `esp_get_free_heap_size()`. Called twice:
after `hc_runtime_health_bind_task()` at boot, and after the offline-cache restore
inside `refresh_offline_clock_view` — the exact site of the observed overflow. The
bridge's own `Restored offline authorisation cache from flash` line is not duplicated.

### 3. `offline_queue_flash.c` rewritten — partition-relative offsets, bounds checks, real error propagation
Found and fixed five defects:
- **Absolute flash addresses** passed to `esp_partition_read/erase/write`
  (`ESP_ERR_INVALID_ARG` on every write — the boot-log failure); all offsets are now
  partition-relative (offset 0 = partition start).
- The **final partial sector** (`region_bytes` not sector-aligned) was silently
  skipped; it is now erased full-sector and written with its real length.
- **Enqueue wrote the sector of a stale `head`** captured *before* `append` (which
  scans for another free/synced slot); it now locates the actually-written slot by
  matching `event_id` **and** the just-assigned sequence number.
- `mark_synced` used `memcmp(…, 36)` past the end of a NUL-terminated `event_id`;
  switched to bounded `strncmp`.
- **Write errors were swallowed.** Every `write_back_*` returns `esp_err_t`; failures
  propagate as the new `HC_OFFLINE_APPEND_FLASH_ERROR` and are surfaced on the display
  as **"Not Persisted"** (`enqueue_offline_decision` branch in `access_main.c`) —
  no false persistence success. Overwriting the oldest slot also rewrites the slot-0
  header sector so the durable dropped count survives.

### 4. attendq format/CRC/power-loss contract preserved
`offline_queue.c` (record layout, magic `HCOQ`, CRC32, `SYNCED_MARK 0x80000000`,
88-byte slots at `(N+1)×88`) is untouched; the flash shim stays format-compatible.
All 6 partition CSVs (smart-home + access, 4/8/16 MB) carry `attendq`; OTA only
rewrites app slots, so queued records survive upgrades.
`gcc -Wall -Wextra -Werror test_offline_queue` → **9/9 pass**
(attach_empty, append_and_peek_ordered, reboot_resumes, torn_write_is_ignored,
mark_synced_only_after_confirmation, full_queue_reports_overflow, rejects_bad_input,
crc32_reference, uid_and_id_are_terminated).

### 5. OTA `version`/`target_version` contract verified on both sides
- Worker `otaPayload` (`routes/firmware.ts`) now sends **both** `version` and
  `target_version` (plus `history_id`, `release_id`, `ota_url`, `sha256`,
  `size_bytes`, `board_role`, `wifi_window`).
- Access `handle_ota_command` (`access_mqtt.c`) reads `target_version` with fallback
  to `version`; smart-home `mqtt_manager.c` keeps reading `version`. The boot-time
  version check in `ota_boot_logic.c` is now non-vacuous.

### 6. HTTPS-only attendance submission
New `hc_backend_url_is_secure()` in `firmware/main/url_normalize.c/.h`:
`https://` → secure; `http://` → secure only for `localhost`, `127.*`, `[::1]`
(local wrangler dev keeps working); anything else → not secure. Enforced at three
points in `access_main.c`:
1. decision input `cloud_ok = wifi_ok && mqtt_ok && hc_backend_url_is_secure(...)` —
   plaintext backends are treated as unreachable, so taps are decided locally and
   queued, never sent in the clear;
2. a bypass-proof guard at the top of `dispatch_scan_event_to_cloud` that refuses the
   POST with a warning;
3. `sync_offline_queue` early-returns once with
   *"queued attendance stays on flash until the URL is corrected"*.
Normalization still stores explicit `http://` unchanged (enforcement is at
submission/decision, not rewriting stored config). Host tests added to
`firmware/test/test_access_progress.c` (12 assertions: https, loopback http,
public http, no-scheme, other schemes, NULL, `localhost.evil.com`).

### 7. Attendly Settings → Board & Hardware card
New section replaces the old 3-field "Board" card (`AttendlyWorkspacePage.tsx`,
`data-testid="attendly-board-hardware"`), with `deriveAttendlyBoardHealth()` exported
for tests. Health is computed **only** from `pairing_status` + `mqtt_connected` +
heartbeat freshness (180 s, matching the Worker's `DEFAULT_OFFLINE_TIMEOUT_SECONDS`)
— never from `status` alone:
- **green** Online — paired, MQTT up, fresh heartbeat;
- **orange** Offline (stale heartbeat, age shown) / MQTT Disconnected / Pairing Incomplete;
- **red** Pairing Revoked;
- **grey** No Board / **Not Reported** (pairing never reported, or heartbeat never sent).
Identity rows: board name+model, chip/IP, pairing, Wi-Fi, MQTT, last heartbeat,
firmware, reported family, board ID — every missing value renders **"Not reported"**,
nothing is invented, no credentials are shown, and the card renders from data already
fetched (offline-visible).

### 8. Attendly flash/setup/repair/recovery UX with presentation mode
`ControllerSetupModal` gained `presentation?: "myBoards" | "attendly"` and a new
`diagnostics` view. In Attendly mode the entry picker offers:
- **A · Install / Reinstall Firmware** → USB flasher (family-locked `homecoreos-access`),
- **B · Setup Reader** → BLE or local-page setup,
- **C · Repair Connection** → BLE/Wi-Fi/USB repair,
- **D · Recovery & Diagnostics** → new screen with reader state (pairing, Wi-Fi, MQTT,
  firmware, last heartbeat — all "Not reported"-safe), detection guidance, and paths
  into recovery (progress, failure reason, next action come from `UnifiedRecoveryPanel`)
  or firmware reinstall.
Headers/a11y titles/subtitles are branded per view (`Reader`, `Install / Reinstall
Reader Firmware over USB`, …). The flow reuses the existing modal — no duplicate code.

### 9. My Boards copy gated in both required places
- `ControllerSetupModal.tsx` recover note: Attendly shows *"…A replaced reader is
  staged from Replace Board first."* instead of *"Restore deleted boards from My Boards
  trash first."*
- `UnifiedRecoveryPanel.tsx:30` `matchRecoveryBoard`: takes the presentation and, when
  unmatched, tells Attendly operators to *check Board & Hardware* or *use Setup Reader*
  — never to open the My Boards trash (Attendly boards never land there).
  Existing callers/tests are unaffected (default `"myBoards"`).

### 10. OTA management in Settings → Firmware & Updates
- Releases are fetched with the **server-side family filter**
  `/api/firmware/releases?firmwareFamily=homecoreos-access` (client-side family check
  kept as defence in depth).
- Three explicit states: **loading** spinner, **error** `StatusAlert` (an API failure
  can no longer masquerade as an empty catalog — the old `.catch(() => [])` is gone),
  and **empty** ("no releases published — use USB").
- Release rows show version/channel, **Installed** badge, and an **Update Over Air**
  button (disabled until the board is online) calling the new project-scoped endpoint;
  busy state per release; target/current version line with `data-testid`s.
- Purpose→family mapping added in Worker `GET /api/firmware/updates`: a
  `board_purpose === "project"` board only ever gets `homecoreos-access` releases and
  smart-home boards only `homecoreos` (the chip-level compat check alone would have
  offered cross-family images).

### 11. Project-scoped update endpoint with shared OTA core
Extracted the full OTA start logic into exported
`startOtaForBoard(c, boardInstanceId, releaseId)` in `routes/firmware.ts` (online
check, published/OTA-image check, **purpose→family gate**, strict hardware compat,
OTA file lookup, MQTT/relay delivery, EMQX config check, supersede + history insert,
payload publish with both version keys, activity + realtime events). The generic
`POST /api/firmware/ota/start` is now a thin wrapper, and new
**`POST /api/projects/:projectId/firmware/ota`** (`{ releaseId }`, staff-only,
account-scoped project lookup, 409 when no board is assigned) delegates to the same
helper — identical gates, no logic drift. `npm run typecheck` (shared+web+worker)
passes.

### 12. RFID diagnostic logging, enrollment states, server-authoritative policy
- **RC522**: boot line `RFID reader at boot: ready|NOT READY (version=0x..)` after
  interface bring-up (init success/failure + pin list already logged by the driver);
  failed probe still notes `rc522_no_response` into runtime health.
- **Tap trace**: after every poll the firmware logs
  `RFID tap: raw N byte(s), uid=…, route=…, enroll=…, event=…` with a readable route
  (`queue_offline | send_to_backend | offline_reject | unconfigured_reject |
  invalid_uid | ignore_debounce`) — covering raw UID, normalization, debounce,
  routing and event-id creation in one line.
- **HTTP**: `Scan event POST /api/device/project/scan: event=… uid=… enroll=…`,
  `Scan event response: ESP_OK|…`, and `Backend verdict for …: accepted=true|false`.
- **Queue decisions**: queued (with pending count), overwrite warning, flash failure
  ("Not Persisted"), and rejection each log distinctly.
- **Enrollment modal states**: the machine already presents starting → waiting →
  detected → validating → saving → success plus terminal already-registered /
  rejected / timeout / cancelled / error / conflict; live-tap is gated on `boardOnline`
  and closing the modal cancels a live session.
- **Policy is server-authoritative online**: when paired + Wi-Fi + secure-cloud are up,
  every tap goes to the Worker (`SEND_TO_BACKEND`); the board's cached policy engine
  only decides while the uplink is down, and enrollment is refused offline
  ("Enroll Needs Cloud").

### 13. Workflow per-board diagnostic artifact
`build-access-firmware.yml` gained an `if: always()` upload step per matrix board:
`build/homecoreos-access.elf` (addr2line for crash backtraces), `.map`,
the exact `sdkconfig` used, and `build.log`, as
`homecoreos-access-<board>-diagnostics`, 30-day retention, `if-no-files-found: warn`
so a failed row still ships what it has. YAML validated.

### 14. Regression tests run — honest results
| Suite | Result |
|---|---|
| `test_offline_queue` (gcc `-Werror`) | **9/9 pass** |
| `test_access_logic` (gcc `-Werror`) | pass |
| `test_attendance_policy` (24 shared vectors) | pass |
| `test_access_progress` + `url_normalize` (new HTTPS tests) | pass |
| `verify_access_firmware.py` | OK — 20 targets, partitions synced |
| `verify_firmware_includes.py` | OK — 36 sources, 31 headers |
| `verify_access_locking.py` | OK — 21 files, 185 functions |
| `offline_queue_report.py --check` | OK — contract satisfied |
| `unittest discover -s firmware/scripts -p test_verify_*.py` | OK (24+ tests; the trailing "FAILED" line is a passing test asserting `main()` returns 1) |
| Worker `vitest run` (full) | **212/212 pass** (33 files) |
| Web `vitest run` (full) | **393/393 pass** (47 files) |
| Shared `vitest run` (full) | **318/318 pass** (23 files) |
| `npm run typecheck` (shared, web, worker) | exit 0 |
| `npx eslint apps packages database` | clean |

Not run here: on-device ESP-IDF build/flash (no toolchain in this sandbox) — CI's
`build-access-firmware.yml` matrix (20 targets) covers it, and the diagnostics
artifact from item 13 now ships the ELF/map/sdkconfig/log for every board.

---

## Files changed (14)
- `firmware/access/main/access_config_bridge.c` — heap cards buffer
- `firmware/access/main/access_main.c` — headroom logs, HTTPS gates, tap/HTTP/queue diagnostics, FLASH_ERROR display
- `firmware/access/main/access_mqtt.c` — `target_version` fallback
- `firmware/access/main/offline_queue.h` — `HC_OFFLINE_APPEND_FLASH_ERROR`
- `firmware/access/main/offline_queue_flash.c` — rewrite (offsets, bounds, write-back errors, slot location)
- `firmware/main/url_normalize.c/.h` — `hc_backend_url_is_secure()`
- `firmware/test/test_access_progress.c` — HTTPS-only tests
- `.github/workflows/build-access-firmware.yml` — per-board diagnostics artifact
- `apps/worker/src/routes/firmware.ts` — `/updates` family filter, `startOtaForBoard` extraction, both version keys
- `apps/worker/src/routes/projects.ts` — `POST /:projectId/firmware/ota`
- `apps/web/src/features/projects/AttendlyWorkspacePage.tsx` — Board & Hardware card, Firmware & Updates panel, reader actions, presentation wiring
- `apps/web/src/components/controllers/ControllerSetupModal.tsx` — presentation mode, diagnostics view, gated copy
- `apps/web/src/components/controllers/UnifiedRecoveryPanel.tsx` — gated unmatched-board advice
