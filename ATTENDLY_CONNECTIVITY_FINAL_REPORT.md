# Attendly Connectivity — Final Implementation Report

Branch: `arena/2ad3b22a-homecoreos` (from `eb32e0ac0b53e23521a2f9e8409fa3655ae6ee47` of `main`).
Scope: `HomecoreOS-Access` (`firmware/access/`) only. Standard HomecoreOS smart-home / Controller / Node / ESP-NOW functionality was deliberately left untouched.

---

## 1. Actual connectivity architecture after the changes

**Direct cloud only (Attendly / HomecoreOS-Access):**

```
Wi-Fi STA  ->  HTTPS pairing authorization (POST /api/device/pair)  ->
  EMQX MQTT over TLS (8883)  ->  authenticated Worker heartbeat (POST /api/device/heartbeat)
                                                    ->  Worker verification (verified=true)
```

- The Worker issues board-specific MQTT credentials (username/password/client_id/topic_prefix) + a device API token after successful authorization. The board stores them and reuses them on every reconnect.
- **Normal reconnection never consumes another pairing code.** Replaying an already-used code is refused (`400`).
- Success is reported **only** after MQTT auth + Worker heartbeat verification — never on saved Wi-Fi creds or HTTPS pairing alone.
- One authenticated MQTT TLS connection + heartbeat/project topics in normal operation. Bounded backoff reconnect (15 s / max 3 / outage coalescing in `access_mqtt.c`). No auto BLE/AP on network loss.
- Temporary recovery via the existing physical mechanism (BOOT press / `physical_confirmed`), timeout returns to normal, creds never erased on network failure.
- No BLE required on boards without BLE provisioning; the local Wi-Fi portal remains usable for setup and repair on all compatible boards.
- ESP8266 and ESP32-H2 remain excluded (FATAL_ERROR on `esp32h2`; ESP8266 not in the 20-target Access build matrix).

**Four entry points (one shared provisioning engine + validation + state machine):**
- BLE Setup (unpaired) — BLE + setup AP, same form, same validator (`hc_portal_evaluate_form`), same stage machine.
- BLE Repair (paired) — Wi-Fi-only repair preserving project identity/MQTT creds/token.
- Local Webpage Setup (unpaired) — "Attendly Reader Setup" page, SSID/password/pairing-code, URL only when no stored default, "Save & Connect".
- Local Webpage Repair (paired) — Wi-Fi repair variant, pairing code optional, identity preserved.

---

## 2. ESP-NOW references removed from Attendly / files cleaned up

Removed/gated **only** in `HomecoreOS-Access`:

- `firmware/access/main/Kconfig.projbuild` — removed `HOMECORE_ROLE_DEFAULT` (`"controller"`) and `HOMECORE_ESPNOW_CHANNEL` blocks.
- `firmware/access/main/CMakeLists.txt` — confirms `espnow_link.c` and `role_runtime.c` are NOT compiled; `ACCESS_REQUIRES` has no ESP-NOW component.
- `firmware/access/main/access_config_bridge.c` — heartbeat now reports `role=access`, `cm=wifi_mqtt` (was `role=controller`).
- `firmware/access/main/access_mqtt.c` / `.h` — removed `hc_access_mqtt_publish_project_event()` (no MQTT `${prefix}/project/event` scan copy).
- `firmware/access/main/access_main.c` — scan delivery is now single authoritative HTTPS POST `/api/device/project/scan`; MQTT publish call removed.
- `firmware/main/ble_provisioning.c:505-506` — `espnow_supported`/`espnow_link` omitted from the BLE status snapshot for the `homecoreos-access` family.
- `firmware/main/recovery_logic.c` — `HC_REC_ACTION_ESPNOW` refused when `espnow_supported == false` (every Access reader), with a clear reason string.
- `apps/worker/src/routes/device-api.ts` — role enum extended with `"access"` (project boards report "access", never masquerade as Controller/Node).

Not touched (by design): standard smart-home firmware, Controller/Node roles, ESP-NOW pairing/fallback/assignment, peer discovery, unrelated boards.

---

## 3. Local webpage changes (`firmware/main/wifi_portal.c`)

Added an **Attendly Reader Setup** profile rendered by the existing shared portal for `HOMECORE_FIRMWARE_FAMILY == "homecoreos-access"` — the normal Controller page is untouched.

**New page (`portal_get_handler_access`):**
- Title: "Attendly Reader Setup".
- Unpaired board: Wi-Fi network name, Wi-Fi password, Attendly project pairing code, website URL **only when no valid stored default**, one "Save & Connect" action.
- Paired board (repair): Wi-Fi repair variant — pairing code optional, identity/MQTT creds/token preserved.
- Board info line: UID, firmware version, board model, target chip, pairing state, Wi-Fi status (no secrets).
- Live status polling (`/api/recovery`) mapped to Attendly stages: Connecting to Wi-Fi / Connecting to HomecoreOS / Authorizing Attendly project / Connecting to MQTT / Verifying board / Connected-or-exact-failure. "Retry pairing now" reuses the stored code.
- Page stays open and polling until the cloud verifies the board; form submission is never reported as success.

**Shared validation (`firmware/main/portal_form_logic.{c,h}`, new):**
- One rule set for the local page, BLE payload, and recovery console: 63-byte SSID/password caps, 6-digit pairing code, URL normalization via `hc_normalize_backend_url`, repair-vs-pair classification, physical-proof gating for recovery re-pair.
- Errors are fixed strings — passwords, MQTT secrets, API tokens, and pairing codes are never echoed.

**POST `/provision`:** both profiles now route through `hc_portal_evaluate_form`. Attendly save-and-connect page keeps polling until verification; the Controller page keeps its existing "saved" behavior.

---

## 4. Root causes found and fixes applied

| Root cause | Fix |
|---|---|
| Access firmware reported heartbeat `role=controller`, so a project board could be mistaken for a smart-home board. | `access_config_bridge.c` now reports `role=access`, `cm=wifi_mqtt`. |
| Scan events sent over both MQTT `${prefix}/project/event` and HTTPS `/api/device/project/scan`; the Worker has no MQTT consumer, so the MQTT copy risked duplicate attendance records. | Removed the MQTT publish (`access_mqtt.c`/`.h`, `access_main.c`); HTTPS is the single authoritative, idempotent path keyed by `(project_id, event_id)`. |
| Shared BLE status snapshot and recovery console exposed `espnow_supported`/`espnow_link` and offered an ESP-NOW repair for boards without an ESP-NOW radio. | Gated both for `homecoreos-access` (omitted/refused with reason). |
| Docs §4 said "Offline Queue Protocol" but firmware rejects/does-not-queue scans when offline — conflicting with a "64-scan queue" that does not exist. | Rewrote §4 as "Device-to-Cloud Scan & Feedback Protocol", removed the MQTT copy, documented "no offline queue; rescan after connectivity restored". |
| Portal form validation was duplicated/informal; BLE and the local page could diverge, and the Attendly page had generic Controller wording. | New shared `portal_form_logic` single validation/classification; Attendly portal profile renders Reader terminology. |
| Worker role enum lacked `"access"`, so Access heartbeats could be rejected as an unknown role. | Added `"access"` to the `boardRole`/`role` enum in `device-api.ts`. |

---

## 5. Automated tests and exact results

### Firmware host C tests (gcc, host — all passed)
- `test_portal_form_logic.c` (new): Attendly first-setup requires code / repair preserves pairing / 6-digit code / 63-byte SSID/password limits / URL show/hide & normalization / Controller modes unchanged / recovery physical-proof gating / errors never carry secrets — all assertions passed.
- `test_recovery_logic.c` (extended): ESP-NOW repair allowed only when `espnow_supported`; refused with reason when false — all assertions passed.
- `test_access_logic.c` — OK (all assertions passed).
- `test_access_progress.c` + `url_normalize.c` — passed.
- `test_pairing_logic.c` — 116 checks passed.
- `test_provisioning_logic.c` — passed.
- `test_ble_protocol_logic.c` — passed.
- `test_io_state_logic.c` — passed.
- `test_ota_boot_logic.c` — passed.
- `test_role_logic.c` — passed.
- `test_sensor_driver_logic.c` — passed.
- `test_connectivity_logic.c` — passed.

### Python validators / CI checks (all passed)
- `verify_access_firmware.py` — 20 compatible ESP32 targets, ESP8266 & ESP32-H2 excluded, partitions synced (extended to assert no ESP-NOW/Controller/Node refs in Access tree, heartbeat role "access", Attendly portal profile present).
- `verify_board_capabilities.py` — 21 profiles, 20 overlays, generated headers current.
- `verify_firmware_includes.py` — 33 sources, 28 headers, all calls/declarations in scope.
- `test_verify_access_firmware.py` — 4 tests OK (added Access-tree ESP-NOW/role-absence assertions).

### Backend / frontend Worker tests (vitest, all passed)
- `test/attendly-connectivity.test.ts` (new, 6 tests): MQTT credentials issued once per project board; `verified=false` until heartbeat, `verified=true` after; unknown/malformed device API token refused; Wi-Fi repair preserves project identity, MQTT credential hash, device API token, and project link; project board never appears in the ordinary Controller list; invalid pairing code refused without echoing the code.
- `test/pairing-integrity.test.ts` — 11 tests passed.
- `test/unified-device-roles.test.ts` — 18 tests passed.
- `test/projects-and-attendly.test.ts` — 9 tests passed.
- `tsc --noEmit` — exit 0 (no type errors).

### Not performed in this sandbox
- Firmware `idf.py` builds — no ESP-IDF/xtensa toolchain available in the sandbox (see §8).
- Hardware tests — not performed (per standing instruction, never claimed).

---

## 6. Board builds and CI results

- `.github/workflows/ci.yml` already builds/runs the Access firmware matrix, C host tests, Python verifiers, and `npm run test` (vitest over all Worker tests, which now picks up `attendly-connectivity.test.ts` automatically). I added the `test_portal_form_logic` host test to the CI "Run firmware connectivity & HomecoreOS-Access host tests" step.
- **Actual `idf.py` board builds were not executed** — no ESP-IDF toolchain in this sandbox. The Access CMake config gates `esp32h2` with FATAL_ERROR and the build matrix targets 20 compatible ESP32 boards (ESP8266/ESP32-H2 excluded), verified by `verify_access_firmware.py` and `verify_board_capabilities.py` rather than a real toolchain build.

---

## 7. Physical hardware tests performed

**None.** No physical BLE, Wi-Fi, MQTT, RFID, heating, or reconnection tests were performed on hardware, and none are claimed in this report. Per the standing instruction, hardware results are listed as pending (§8) rather than asserted.

---

## 8. Hardware tests still pending

1. `idf.py` build for every compatible HomecoreOS-Access board target (20 ESP32 models) — requires ESP-IDF toolchain; blocked in sandbox by toolchain absence.
2. ESP8266 / ESP32-H2 exclusion confirmed by config/Kconfig, not by a physical flash attempt.
3. Physical BLE Setup, BLE Repair, Local Webpage Setup, Local Webpage Repair flows end-to-end on real boards.
4. Heap / stack / reconnect backoff / NVS write-frequency measurements on hardware.
5. Failure-matrix hardware runs: wrong Wi-Fi password, router unavailable, internet-down-while-associated, Worker unavailable, MQTT broker unavailable, invalid MQTT credentials, MQTT disconnect/reconnect, power loss during setup, restart after pairing, recovery timeout.

---

## 9. Offline-first attendance (added on `arena/c08e8b0d-homecoreos`)

The reader now decides and stores taps with no uplink, and the dashboard is a
faithful view of what the reader actually recorded. This section supersedes the
"online-only" implication of §1: online remains the normal path, and offline is a
first-class, tested path rather than an error state.

### 9.1 Firmware

| Area | Implementation |
| --- | --- |
| Authorisation cache | Bootstrap (`GET /api/device/project/bootstrap`) stores policy + up to 128 `cardUid`/`displayName` pairs as an NVS **blob**. Strings were rejected by NVS above 4000 B, which silently lost the roster at ~57+ cards. |
| Offline decision | The shared policy engine's C mirror evaluates the tap against the cached policy and stamped `policyVersion`; results are `Welcome`/`Goodbye`/`Shift already completed`/`Not Authorised`/`Auth Cache Stale`/`Offline: No Cache`/`Enroll Needs Cloud`. |
| Durability | Append-only queue in the `attendq` partition, magic + CRC32 per record, torn writes detected and skipped. 742/1 487/2 976 records on 4/8/16 MB boards. |
| Upload | `POST /api/device/project/offline-batch`, batched ≤16, retired only on a matching `results[].eventId`, `batchAborted` keeps everything, backoff 15 s → 300 s. |
| Time | No RTC/SNTP; wall time is an anchor from the Worker's `serverTimestamp` plus uptime. Untrusted clocks are uploaded with `clockTrusted:false` and in UTC; the Worker derives workspace-local time. |
| Concurrency | The access mutex is non-recursive. All re-entrant paths were split into `_locked` variants and the rule is enforced statically. |

### 9.2 Defects found and fixed in this pass

| ID | Symptom | Root cause | Fix |
| --- | --- | --- | --- |
| **BUG-OFF-01** | Reader freezes with no log line shortly after boot | `refresh_offline_clock_view()` held the access mutex, then called `hc_access_restore_bootstrap_state()`, which took the same non-recursive mutex | Split into `apply/serialize/restore_bootstrap_locked()`; the refresh releases the lock before restoring. `verify_access_locking.py` now fails CI on any recurrence. |
| **BUG-OFF-02** | A site with many employees came back from a reboot showing `Offline: No Cache` | The cache was saved with `nvs_set_str`, which fails above 4000 B; the failure was unchecked | Switched to `nvs_set_blob`, checked and logged the result, and sized `HC_OFFLINE_CACHE_JSON_MAX` from the cache's own limits instead of a guessed 8 KB. |
| **BUG-UI-01** | Enrollment modal stuck on "Waiting for card tap..." even though the card had been saved | The dashboard discarded the session id and never polled it | Session id is kept, the modal polls, and `Success` is reached only from a terminal server response carrying the saved card. Implemented as a tested state machine. |
| **BUG-UI-02** | Manual card registration always failed | The dashboard POSTed to `/attendly/cards`, which has no POST handler (the route is `/attendly/cards/manual`) | Corrected URL; a UI test asserts the old URL is never used. |
| **BUG-UI-03** | "Deactivate Card" reported "Invalid RFID card update." | The dashboard sent `status: "inactive"` and updated optimistically | Sends the DB id in path and body, uses the accepted token, and only reports success after the server returns the saved row. Reactivation is reachable from the same row. |
| **BUG-API-01** | `GET /attendly/enrollments/active` always 404'd | `/:sessionId` was registered first and captured `"active"` | Reordered; a Worker test pins it. |
| **BUG-CMP-01** | 20/20 ESP-IDF board builds red | `monotonic_ms()` defined below its first use, no prototype | Moved above its first use. |
| **BUG-CMP-02** | 20/20 ESP-IDF board builds red | `dec->line1` is an inline array, so testing it against NULL is always true (`-Werror=address`) | Test `line1[0]` instead. |
| **BUG-CMP-03** | 20/20 ESP-IDF board builds red | `%02u` into a 6-byte buffer, `%06lx…` into 37 bytes: `-Werror=format-truncation` | `batch_id` was genuinely 9 bytes too small (a corrupted id on every upload); the time buffers now clamp into a local so the bound is real rather than padding the buffer |

### 9.3 Verification for §9

- Firmware: `test_access_logic` (offline decisions + RFC3339 round-trip over a full
  year), `test_offline_queue` (durability, CRC, wraparound, overflow),
  `test_attendance_policy` (24 shared vectors), `verify_access_locking`
  (21 files / 182 functions), `offline_queue_report --check` (20/20).
- Worker: 212/212 across 33 files, including 19 Attendly lifecycle and
  offline-batch cases.
- Web: enrollment state machine 14/14; enrollment and card lifecycle UI 4/4.
- ESP-IDF: **20/20 board targets build green** in CI run
  [46495409827](https://github.com/sa8650/HomecoreOS/actions/runs/46495409827).
  This is the only real compile check for the access firmware — three of the
  four compile defects above could not appear in a host build.
- Pending, and not claimed: a real power cut on hardware with a full 128-card
  cache, and an actual multi-hour offline window.

---

## Verification summary

All testable logic in this sandbox is green: C host unit tests, Python firmware validators, Worker backend/frontend tests, and TypeScript typecheck. The remaining items (real `idf.py` board builds and physical hardware tests) require an ESP-IDF toolchain and physical Attendly readers and are explicitly listed as pending rather than claimed.
