# Projects Platform & Attendly (`HomecoreOS-Access`)

HomecoreOS includes a first-class **Projects** platform (`/projects`) for building dedicated, single-appliance ESP32 hardware systems — complete with conflict-checked wiring schematics, isolated project firmware, guided 7-step hardware installation, live cloud synchronization, and board replacement.

Its flagship built-in hardware appliance is **Attendly — RFID Attendance Management System**, powered by dedicated **`HomecoreOS-Access`** ESP-IDF firmware (`firmware/access/`).

---

## 1. Zero-Extra-Infrastructure Architecture

Projects & Attendly use the existing HomecoreOS stack. The implementation is not yet verified end-to-end on physical hardware; see the limitations below before deployment:

| Layer | Implementation |
|---|---|
| **Shared Catalog & Pin Engine** | `packages/shared/src/projects/` (`ATTENDLY_PROJECT_TEMPLATE`, `evaluateBoardForProjectTemplate`, `resolveDefaultProjectPinMap`, `validateProjectPinConfig`, `buildProjectBoardWiringPlan`, `evaluateAttendanceScan`) |
| **PostgreSQL Schema** | `database/migrations/0013_projects_and_attendly.sql` (`project_templates`, `projects`, `project_board_assignments`, `project_employees`, `project_rfid_cards`, `project_rfid_enrollments`, `project_attendance_events`, `project_attendance_records`, `project_events`, plus `firmware_releases.firmware_family` & `board_instances.board_purpose`), extended by `0017_attendly_offline_and_policy.sql` (offline provenance, enrollment lifecycle columns, policy versions) and `0018_attendly_enrollment_association.sql` (nullable enrollment `employee_id` for association-first live enrollment) |
| **Dedicated ESP-IDF Firmware** | `firmware/access/` (`HomecoreOS-Access`, family slug `homecoreos-access`), CI build matrix `.github/workflows/build-access-firmware.yml` |
| **Cloudflare Worker API** | `apps/worker/src/routes/projects.ts`, `apps/worker/src/lib/project-scan-processor.ts`, and `apps/worker/src/routes/device-api.ts` |
| **Real-Time Browser Sync** | Existing EMQX Serverless account channel (`entity: "project"` events & snapshots over MQTT WebSocket) |
| **Frontend Console** | `apps/web/src/features/projects/` (`/projects`, `/projects/templates/:slug`, `/projects/:id/setup`, `/projects/:id`) |

---

## 2. Strict Firmware Family Isolation (`homecoreos` vs `homecoreos-access`)

Smart-home controller/node boards and dedicated project terminals never share firmware binaries:

1. **`HomecoreOS` (`firmware_family = 'homecoreos'`)**:
   - Standard smart-home relay/switch/sensor/ESP-NOW firmware (`firmware/main/`).
   - Shown in `/my-boards` and `/firmware` by default (`GET /api/firmware/releases` defaults to `firmware_family = 'homecoreos'`).
2. **`HomecoreOS-Access` (`firmware_family = 'homecoreos-access'`)**:
   - Dedicated RFID access & attendance terminal firmware (`firmware/access/`).
   - Artifact naming convention:
     - `homecoreos-access-<board_slug>-v<version>-usb-factory.bin`
     - `homecoreos-access-<board_slug>-v<version>-ota.bin`
   - Contains **no** smart-home relay, dimmer, switch, or automation tasks.
3. **Defense-in-Depth Cross-Family Guards**:
   - **Pairing (`/api/device/pair`)**: Rejects `homecoreos` firmware attempting to pair with a `board_purpose = 'project'` board and `homecoreos-access` firmware attempting to pair with a `board_purpose = 'smart_home'` board (`400` with `reason: "incompatible_firmware"`). The rejected code is **released back** to the project so the user can flash the right image and retry with the same code.
   - **OTA (`POST /api/firmware/ota/start`)**: Blocks dispatching a release whose `firmware_family` does not match the target board's purpose (`409 Conflict`).
   - **USB Flash Audit (`POST /api/firmware/usb-flash-events`)**: Rejects recording cross-family USB flashes (`409 Conflict`).
   - **Device Scan Ingestion (`/api/device/project/scan`)**: Verifies bearer credential ownership, `board_purpose === 'project'`, and `reported_firmware_family === 'homecoreos-access'`.

---

## 3. Compatible ESP32 Boards & Hardware Safety Rules

### Board Compatibility (`20` Compatible Catalog Models)
`evaluateBoardForProjectTemplate` inspects every catalog board's connectivity and `gpio_definitions`:
- **Supported (`20` Wi-Fi ESP32 models)**: Espressif `ESP32-DevKitC V4`, `ESP32-S2`, `ESP32-S3`, `ESP32-C3`, `ESP32-C5`, `ESP32-C6`, Seeed Studio `XIAO ESP32C3 / ESP32S3 / ESP32C6`, and Waveshare Wi-Fi ESP32 boards.
- **Automatically Excluded (`2` catalog models)**:
  - **`NodeMCU ESP8266`**: Excluded (no ESP-IDF v5.x / EMQX TLS 8883 / BLE provisioning runtime).
  - **`ESP32-H2-DevKitM-1`**: Excluded (802.15.4 + BLE only — no integrated 2.4 GHz Wi-Fi radio).

### Critical Electrical Rule
- **MFRC522 13.56 MHz SPI Reader (`VCC = 3.3V ONLY`)**: Both the interactive SVG schematic (`ProjectBoardWiringDiagram.tsx`) and Step 4 assembly checklist explicitly warn **never** to wire MFRC522 `VCC` to `5V`/`VIN`.
- **Conflict-Checked GPIO Assignment**: Automatically avoids flash/PSRAM pins (`GPIO6–11` on classic ESP32), USB D+/D- pins (`GPIO19/20` on S3/C3/C6, `GPIO13/14` on C5), input-only GPIOs (`GPIO34–39`) for output roles (`SCK`, `MOSI`, `CS`, `RST`, `Buzzer`, `SDA`, `SCL`), and boot strapping pins where safe alternatives exist.

---

## 4. Device-to-Cloud Scan & Feedback Protocol

1. **Dynamic Config Sync (`${prefix}/config/snapshot`)**:
   - When `board_purpose === 'project'`, `ConsolidatedControllerConfigSnapshot` includes:
     ```json
     {
       "project": {
         "projectId": "<uuid>",
         "slug": "attendly",
         "displayType": "ssd1306_oled",
         "scanDebounceMs": 4000,
         "policyVersion": 3,
         "pins": {
           "rc522_sck": 18,
           "rc522_mosi": 23,
           "rc522_miso": 19,
           "rc522_cs": 5,
           "rc522_rst": 27,
           "buzzer": 26,
           "display_sda": 21,
           "display_scl": 22
         }
       }
     }
     ```
   - The Worker publishes a snapshot whenever the project's configuration changes — an attendance-policy save, a card activation/deactivation/deletion, an employee archive, or the save step of live enrollment. `policyVersion` is part of the structural hash, so a policy save always yields a new snapshot. The firmware treats `config/snapshot` (and the `sync_config` system command) as a cue to re-fetch the offline bootstrap immediately: policy and authorization changes reach flash in seconds instead of waiting for the 10-minute refresh (§7).
2. **Card Tap Flow**:
   - `HomecoreOS-Access` reads ISO14443A UIDs over SPI (`rc522_driver.c`), normalizes uppercase hex, applies local debounce, and sends the scan event over authenticated HTTPS to `POST /api/device/project/scan`, where it is processed once by the Worker. There is **no** MQTT `${prefix}/project/event` copy: the Worker has no consumer for it, and a second delivery path could only create duplicate attendance records. A read indication is not attendance confirmation.
   - **Enrollment is association-first.** While an Enrollment Session is active (`project_rfid_enrollments.status = 'awaiting_scan'`), the tap only *detects*: the Worker rejects a UID that is already registered in the project (session → `conflict`, answer `rejected_conflict` / "Card Already Registered — Use Another Card"), otherwise stores the UID (`status = 'detected'`, `detected_card_uid`) and answers `card_detected` ("Card Detected / Confirm in App"). A repeat of the same UID is deduplicated; a *different* UID while one is held answers `duplicate_debounced` ("Card Held / Save or Cancel") and keeps the first UID. **Detection writes no card row, no management event and no attendance row.** The dashboard shows the detected UID, the operator picks the user, and `POST /attendly/enrollments/:sessionId/save` re-validates (session live, user active, UID still unregistered), writes the card (via `replace_project_rfid_card()` when it replaces the user's current card), completes the session with the idempotent management event `enroll-save-<sessionId>`, and pushes a config snapshot so the board's offline authorization cache refreshes. Cancel and timeout close the session without writing anything; sessions expire after 90 s and only one live session exists per board. Enrollment needs a paired, reachable board (the start endpoint answers `409` otherwise) and can never complete offline.
   - Otherwise, `evaluateAttendanceScan` classifies the tap (`check_in`, `late_check_in`, `check_out`, `duplicate_debounced`, `rejected_unregistered`, `rejected_inactive_card`) in the project's IANA timezone, updates `project_attendance_records`, publishes immediate buzzer/OLED feedback (`${prefix}/cmd/project`), and broadcasts a live `project` sync event to open browser tabs.
3. **Offline behavior (queue, server decides, confirmed deletion)**:
   - When the link is up, `POST /api/device/project/scan` is the single authoritative, idempotent attendance-processing operation (idempotency key: `(project_id, event_id)`). When it is down, the firmware queues the tap in the flash-backed offline queue (§7): every event carries a unique ID, queued events are deleted **only** after the server's explicit per-event confirmation, and the authorization cache is never deleted by attendance sync. Attendance decisions (Check-in / Check-out / Duplicate) are always made server-side — the firmware only authorizes the card and stores the event.

### Settings layout (Attendly → Settings)

Settings is grouped into clear sections:

| Section | Contents |
| --- | --- |
| **Board & Hardware** | Assigned reader identity, live health, and the guided Setup Reader / Repair Connection / Recovery & Diagnostics flows plus Replace Board |
| **Wiring & Pins** | GPIO editor; the full schematic stays collapsed behind **View Wiring Diagram** / **Hide Wiring Diagram** (inline expand, no separate page) |
| **Attendance Policy** | the read-first compact policy editor described in §6a |
| **RFID & Users** | the registered-card table (UID, label, owner, status, last scan, deactivate/reactivate) and the single **Start Live Card Enrollment** workflow |
| **Firmware & Updates** | OTA releases with the confirmation dialog and persistent progress pipeline described in §8 |
| **Diagnostics** | hardware-test result, reader health, reported firmware, recent warnings & errors, and a link to the recovery console |
| Attendance Data, Project Management | unchanged operational sections |

There is exactly one way to register a card: live enrollment (start → tap → Card Detected → associate a user → Save/Cancel). Manual UID typing and the per-user Register/Replace buttons were removed; card management (deactivate/reactivate) and attendance history are unchanged.

The workspace also has a top-level **Attendance Explorer** section (between
Attendance Log and Settings) — search any employee by name, employee code,
department or RFID card UID, pick a date range, and read or export their
attendance. See §9.

---

## 5. One Project, One Permanent Board

A project owns exactly one `board_instances` row with
`board_purpose = 'project'`, referenced by `projects.board_instance_id`
(a replacement in flight uses `pending_replacement_board_id`). Every flow — first
setup, retry, Wi-Fi repair, account re-pair, recovery — reconnects **that** row:

| Flow | Endpoint | What it does |
| --- | --- | --- |
| Wizard pairing code | `POST /api/projects/:id/pairing-code` | issues a code for the project board (creating the one record only if the project has none yet) |
| Setup / repair with BLE or Wi-Fi | `POST /api/board-instances/:id/regenerate-pairing-code` | rotates the code on the same board; `{projectId}` pins and validates the project link; `operation: "wifi_repair"` keeps pairing and MQTT credentials |
| Recovery (physical confirmation) | `POST /api/projects/:id/pairing-code` | `initial` for a never-paired board, `recovery` otherwise |

The browser never posts to `/api/board-instances` during Attendly setup, and the
Worker refuses a project code that targets a `smart_home` record
(`409`, "ordinary Smart Things controller"). Normal smart-home setup is
unchanged and still creates an ordinary controller.

A board counts as connected only when `pairing_status = "paired"`, MQTT is
authenticated **and** `last_heartbeat_at` is set; `POST
/api/board-instances/pairing-status` reports `verified` on exactly that
condition. The BLE/Wi-Fi setup screens therefore verify in the cloud after
credentials are submitted, instead of trusting the board's own "saved" message.

## 6. ESP32 Board Replacement

From **Board & Hardware → Replace ESP32 Board**:
1. Select a replacement ESP32 board (either the same model or a different compatible Wi-Fi ESP32 model, e.g., migrating from `ESP32-DevKitC V4` to `Seeed XIAO ESP32S3`).
2. `POST /api/projects/:id/replace-board/start` stages the new dedicated board instance and solves conflict-free pins for the replacement hardware.
3. Rewire using the updated schematic, flash `HomecoreOS-Access`, and pair the new board.
4. `POST /api/projects/:id/replace-board/commit` switches the assignment and attempts to revoke the old board's credentials. These operations are not currently a single database transaction; failure and concurrent replacement behavior require further hardening and testing.

## 6a. Attendance Policy Is Configurable, Not Coded

Every attendance rule lives in one object, editable from **Attendly → Settings →
Attendance Policy** and stored on the project. There is no second copy of the
rules in the firmware: the reader receives the policy it must apply and evaluates
taps with it verbatim.

| Rule | Field |
| --- | --- |
| Check-in / check-out, or check-in only | `attendanceMode` |
| Check-in window | `checkInOpenTime`, `checkInCloseTime` |
| Shift start / end | `workStartTime`, `workEndTime` |
| Late threshold | `lateGraceMinutes` |
| Late and after-hours permission | `allowLateCheckIn`, `allowAfterHoursCheckIn` |
| Check-out window | `checkOutOpenTime`, `checkOutCloseTime` |
| Early departure | `earlyDepartureGraceMinutes`, `allowEarlyCheckout` |
| Late checkout | `allowLateCheckout` |
| Minimum time between scans | `minCheckoutIntervalMinutes` |
| Double-tap window | `scanDebounceSeconds` |
| Repeat check-in | `repeatCheckInPolicy`, `allowRepeatCheckInAfterCheckout` |
| Weekday rules | `workingDays`, `enforceWorkingDays` |
| Rejected-scan handling | `rejectedScanBehavior` |
| Wall-clock zone | `timezone` (IANA name) |

**UI grouping (compact read-first editor).** The collapsed state is a
saved-policy summary (rules, timezone, permissions, version, fingerprint, audit
count) plus the reader's real sync state — no fields are rendered until **Edit**:

- **Main section** (shown while editing): attendance mode, workspace timezone,
  check-in open/close, shift start/end, check-out open/close, late grace,
  allow late check-in, allow early checkout, and enforce working days — the
  day selector appears only while enforcement is on.
- **Advanced settings** (collapsed disclosure): early checkout grace, duplicate
  scan window, allow check-in after close, allow checkout after close, allow a
  second check-in after checkout.
- **Removed from the UI but unchanged in storage and enforcement**:
  `minCheckoutIntervalMinutes`, `rejectedScanBehavior`, `repeatCheckInPolicy`.
  The save request carries the full stored object, so these values are never
  reset, and the server keeps applying them (duplicate/minimum-interval
  protection and rejected-scan handling are internal rules, not UI choices).

Saving collapses the form back to the updated summary and shows the *actual*
push outcome for the assigned reader (published / queued while offline /
failed with retry).

Each save assigns a new `policyVersion` and computes a `policyFingerprint` over the
canonical form. The version is what makes the change observable end to end: the
reader caches it, stamps it on every tap (including offline taps), and the
attendance record keeps it, so "why was this tap late?" is answerable months later
with the actual rules that were in force.

Evaluation order matters and is implemented once, in
`packages/shared/src/projects/attendance-policy.ts`, mirrored to C by generated
vectors (24 cases) that both the TypeScript conformance test and
`test_attendance_policy.c` must satisfy. If the two ever disagree, CI fails.

## 7. Offline-First Attendance

The reader must keep deciding taps when the Wi-Fi is down, and every tap must
survive a power cut. That constrains the design more than any online feature, so
it is documented here rather than left to the source.

### 7.1 What the board caches

On every bootstrap the reader receives the whole decision input and stores it in
NVS as a single blob (`off_cach_b` in the `homecoreos` namespace):

| Field | Why the board needs it offline |
| --- | --- |
| `policy` | The attendance rules. The board evaluates taps with **exactly** this object, never a local approximation. |
| `policyVersion` / `policyFingerprint` | Stamped onto every queued tap, so a record can be explained by the rules that were in force at the time. |
| `authorizedCards` | Up to 128 `cardUid` + `displayName` entries. The board can only authorise what it has seen. |
| `timezone` | Recorded for display; the board does **not** apply it (see 7.3). |
| `maxOfflineAuthorizationHours` | After this window the cache is considered stale and taps are refused with `Auth Cache Stale` rather than silently trusting yesterday's roster. |
| `syncedAtUnix` | The freshness reference. Restoring from flash keeps the original sync time, so a reboot does not reset the staleness clock. |

The cache is ~70 bytes per card, so a full 128-card roster is roughly 9 KB. It is
stored as a **blob, not a string**: NVS strings are capped at 4000 bytes, and a
`nvs_set_str` of a full roster fails with `ESP_ERR_NVS_VALUE_TOO_LONG`. That
failure was previously ignored, so a site with many employees came back from a
reboot with `Offline: No Cache`. The save is now checked and logged, and
`HC_OFFLINE_CACHE_JSON_MAX` in `access_config_bridge.h` is derived from the
cache's own limits so the restore buffer cannot be undersized.

### 7.2 The queue

Queued taps live in the dedicated `attendq` partition as an append-only log,
written with a magic word and a CRC32 per record so a torn write from a power cut
is detected and skipped rather than replayed as a bogus scan.

| Board | Partition | Capacity | Offline window at one tap/min |
| --- | --- | --- | --- |
| 4 MB | 64 KiB | 742 records | ~4.4 h |
| 8 MB | 128 KiB | 1 487 records | ~8.7 h |
| 16 MB | 256 KiB | 2 976 records | ~17.5 h |

Records are retired only when the Worker confirms them by `eventId`. A `5xx`
returns `{retryable:true, batchAborted:true}` and the whole batch is kept. A
permanent rejection also retires the record — keeping it would retry it forever.
Retry backoff runs 15 s → 300 s. `offline_queue_report.py --check` is run in CI so
a partition table that cannot hold the contract fails before it reaches a board.

Every upload carries a fresh canonical UUID v4 batch id (`8-4-4-4-12`, 36
characters) drawn from the ESP32 hardware RNG: `offline_batch_id.c` sets the
RFC 4122 version and variant bits and is pinned on the host by
`test_offline_batch_id.c`. The Worker validates `batchId` with
`z.string().uuid()`, so the previous inline format — an `8-8-4-4-12` layout
(40 characters) — was rejected with HTTP 400 while the transport itself was
healthy, leaving every queued record stranded. When an upload does fail, the
serial log records the HTTP status, batch id, submitted/queued counts and the
Worker's own sanitized `error` / `details` text (response-side fields only —
never tokens, MQTT passwords or pairing codes) instead of a bare `ESP_FAIL`;
the failure path parses no results, so nothing is retired without the Worker's
per-event confirmation.

### 7.3 Time, honestly

There is no RTC or SNTP. The board derives wall time from an anchor that is only
ever set from the Worker's `serverTimestamp`:

```
wall_now = anchor_epoch_s + (uptime_now_ms - anchor_uptime_ms) / 1000
```

Until the first sync `clockTrusted` is false. Offline taps are still recorded —
losing attendance is worse than an approximate time — but they are uploaded with
`clockTrusted: false` and in **UTC**, and the Worker re-derives the workspace-local
wall time from the instant. This is deliberate: converting an IANA timezone on an
ESP32 would need a tz database the boards do not carry, and a hand-rolled DST rule
would be wrong somewhere. The board therefore never needs to know the zone, and
the stored record is still correct in the operator's timezone.

`hc_access_parse_rfc3339` / `hc_access_format_rfc3339` are hand-written. ESP-IDF's
newlib coverage of `strptime`/`timegm`/`gmtime_r` varies by version, so relying on
them was not portable. A round-trip test walks every hour of a year.

### 7.4 Offline decisions

| Situation | Displayed | Queued |
| --- | --- | --- |
| Active card, first tap of the day | `Welcome, <name>` | yes, check-in |
| Active card, second tap | `Goodbye, <name>` | yes, check-out |
| Third tap | `Shift already completed` | no |
| Card not in the cache | `Not Authorised` | no |
| Cache older than the window | `Auth Cache Stale` | no |
| No cache at all | `Offline: No Cache` | no |
| Enrollment tap while offline | `Enroll Needs Cloud` | no |

Enrollment can never complete offline: it needs the cloud to enforce UID
uniqueness. Saying so plainly beats a modal that waits forever.

### 7.5 Locking

`hc_access_lock()` is a plain FreeRTOS mutex, not a recursive one. Anything that
runs while the lock is held must call a `_locked` variant, never the public
function. This was violated once — the loop's clock refresh restored the NVS cache
while holding the lock and re-entered through `apply_bootstrap_json()` — which
deadlocks the reader with no log output. `verify_access_locking.py` now enforces
the rule statically over every Access source, and refuses to report success if the
lock is never taken at all.

## 8. Firmware Updates from Attendly → Settings → Firmware & Updates

OTA stays inside the Attendly workspace (no redirect to the generic firmware
page) and follows one contract end to end — web → Worker → MQTT/HTTPS →
firmware → NVS → boot — all keyed by the same history id, firmware family,
target version and progress fields:

- **Confirmation first.** *Update Over Air* only opens a dialog showing the
  installed and target version plus a power/connectivity warning; the job is
  created on **Start Update**, which disables itself so a double click cannot
  start two jobs. Every Update button in the section is locked while a job is
  active or the reader is offline.
- **Persistent progress.** Seven stages — Preparing, Sending, Downloading,
  Verifying, Installing, Rebooting, Completed — driven by the shared stage
  mapping in `apps/web/src/lib/ota-status.ts` / `apps/worker/src/lib/ota-status.ts`
  and migration `0019` (`sending` added to the status CHECK). The percentage is
  shown only where it is trustworthy (`downloading`, `succeeded`, errors);
  checkpoint stages run an indeterminate bar instead of inventing precision.
  Job state restores from `GET /api/firmware/updates` on every Settings open
  (refresh/navigation), with realtime patches plus a 4-second polling fallback
  while the channel is not live.
- **Success means the reader proved it.** The Worker only writes `succeeded`
  after the rebooted reader reports the target version; the UI additionally
  holds the pipeline at *Rebooting* until the workspace's board version matches
  the target, so *Completed* can never appear early.
- **Errors and retry.** Failed jobs show the recorded `error_message` and a
  Retry that re-opens the confirmation for the same release; `pending`/`sending`
  jobs offer Cancel. Terminal outcomes stay visible for 30 minutes after they
  end so a failure survives a refresh.

## 9. Attendance Explorer

**Attendly → Attendance Explorer** answers "find any employee's attendance" at
roster scale (1,000+ employees):

- **Server-side search** — `GET /:projectId/attendly/employees/search?q=`
  matches name, employee code, department, designation or RFID card UID (cards
  first, then a combined `.or` filter) and returns an exact total with a capped
  page. The browser never receives the full roster.
- **Server-side date filtering** — `GET /:projectId/attendly/explorer?from&to`
  accepts ranges up to 93 days, paginates employees (`limit` ≤ 100,
  `offset`), synthesises per-date rows with the same working-day/holiday rules
  as the legacy records endpoint, and applies the status filter
  (`on_time | late | absent | incomplete`) on the server. `incomplete` is the
  derived "checked in but never checked out on a finished day" flag.
- **Individual report** — `GET /:projectId/attendly/employees/:id/summary?from&to`
  returns identification (including the active card UID), aggregates
  (present/late/absent/incomplete days, total worked and late minutes) and the
  daily history for the range only.
- **Exports** — `GET /:projectId/attendly/reports/export` now accepts
  `employeeId` (individual report) and `format=csv|pdf|json`; the PDF is
  generated dependency-free by `apps/worker/src/lib/pdf-report.ts`. All formats
  are filtered to the requested date range server-side.
- **Remembered context** — the selected employee, date preset/range and status
  filter persist in `sessionStorage` per project, and recently viewed employees
  in `localStorage`, so switching report views keeps your place. Presets:
  Today, Yesterday, This Week, This Month, Last Month, Custom Range.

The legacy `GET /:projectId/attendly/records` bulk synthesis remains available
for API consumers but is no longer fetched by the workspace on every load —
the Attendance Log shows the overview's recent scans, and full history lives in
the Explorer.

## Known limitations before production use


- Scan processing and the idempotency ledger are separate database operations, not one transaction. Concurrent or retried scans can race, and a failed ledger write can leave attendance and event history inconsistent. Card replacement has similar partial-failure risks.
- The Access ESP-IDF board builds and the complete flash, provisioning, scan, disconnect and replacement journey must be verified independently; host tests do not prove hardware operation.
- Offline attendance is covered by host tests (decision logic, queue durability, lock discipline, offline-batch UUID v4 format) but has not been exercised on real hardware across a genuine power cut with a full 128-card cache.
- RFID UIDs are identifiers, not cryptographically secure card authentication. Do not use UID-only scans as a security boundary.
