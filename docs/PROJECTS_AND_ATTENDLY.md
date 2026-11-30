# Projects Platform & Attendly (`HomecoreOS-Access`)

HomecoreOS includes a first-class **Projects** platform (`/projects`) for building dedicated, single-appliance ESP32 hardware systems — complete with conflict-checked wiring schematics, isolated project firmware, guided 7-step hardware installation, live cloud synchronization, and board replacement.

Its flagship built-in hardware appliance is **Attendly — RFID Attendance Management System**, powered by dedicated **`HomecoreOS-Access`** ESP-IDF firmware (`firmware/access/`).

---

## 1. Zero-Extra-Infrastructure Architecture

Projects & Attendly use the existing HomecoreOS stack. The implementation is not yet verified end-to-end on physical hardware; see the limitations below before deployment:

| Layer | Implementation |
|---|---|
| **Shared Catalog & Pin Engine** | `packages/shared/src/projects/` (`ATTENDLY_PROJECT_TEMPLATE`, `evaluateBoardForProjectTemplate`, `resolveDefaultProjectPinMap`, `validateProjectPinConfig`, `buildProjectBoardWiringPlan`, `evaluateAttendanceScan`) |
| **PostgreSQL Schema** | `database/migrations/0013_projects_and_attendly.sql` (`project_templates`, `projects`, `project_board_assignments`, `project_employees`, `project_rfid_cards`, `project_rfid_enrollments`, `project_attendance_events`, `project_attendance_records`, `project_events`, plus `firmware_releases.firmware_family` & `board_instances.board_purpose`) |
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
2. **Card Tap Flow**:
   - `HomecoreOS-Access` reads ISO14443A UIDs over SPI (`rc522_driver.c`), normalizes uppercase hex, applies local debounce, and sends the scan event over authenticated HTTPS to `POST /api/device/project/scan`, where it is processed once by the Worker. There is **no** MQTT `${prefix}/project/event` copy: the Worker has no consumer for it, and a second delivery path could only create duplicate attendance records. A read indication is not attendance confirmation.
   - If an **Enrollment Session** is active (`project_rfid_enrollments.status = 'awaiting_scan'`), the Worker attempts to bind the UID or flags a duplicate-card conflict.
   - Otherwise, `evaluateAttendanceScan` classifies the tap (`check_in`, `late_check_in`, `check_out`, `duplicate_debounced`, `rejected_unregistered`, `rejected_inactive_card`) in the project's IANA timezone, updates `project_attendance_records`, publishes immediate buzzer/OLED feedback (`${prefix}/cmd/project`), and broadcasts a live `project` sync event to open browser tabs.
3. **Offline behavior (no offline queue)**:
   - `POST /api/device/project/scan` is the single authoritative, idempotent attendance-processing operation (idempotency key: `(project_id, event_id)`). When Wi-Fi or MQTT is unavailable, the firmware indicates an error and does **not** record or queue the scan — there is no 64-scan offline queue and no deferred flush. A card must be scanned again after connectivity is restored.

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

## Known limitations before production use

- Scan processing and the idempotency ledger are separate database operations, not one transaction. Concurrent or retried scans can race, and a failed ledger write can leave attendance and event history inconsistent. Card replacement has similar partial-failure risks.
- The Access ESP-IDF board builds and the complete flash, provisioning, scan, disconnect and replacement journey must be verified independently; host tests do not prove hardware operation.
- RFID UIDs are identifiers, not cryptographically secure card authentication. Do not use UID-only scans as a security boundary.
