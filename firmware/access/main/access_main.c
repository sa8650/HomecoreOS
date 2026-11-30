#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "access_buzzer.h"
#include "access_config_bridge.h"
#include "access_display.h"
#include "access_logic.h"
#include "access_mqtt.h"
#include "access_progress.h"
#include "cJSON.h"
#include "driver/gpio.h"
#include "esp_app_desc.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "hc_board_capabilities_selected.h"
#include "homecore_config.h"
#include "rc522_driver.h"
#include "recovery_console.h"
#include "recovery_logic.h"
#include "runtime_health.h"

#if !HC_BOARD_HAS_WIFI || !HC_BOARD_HAS_MQTT
#error "HomecoreOS-Access requires a board profile with native Wi-Fi and direct MQTT support."
#endif

static const char *TAG = "hc_access_main";

/**
 * HomecoreOS-Access supervision.
 *
 * Provisioning on an attendance reader is the same problem as provisioning on a
 * controller, so it is solved by the same code: `provisioning_logic` owns the
 * mode (unprovisioned / recovery / normal), `ble_provisioning` owns the GATT
 * relay, `wifi_portal` owns the local page and `pairing_client` owns the claim.
 * This file only sequences them and adds the attendance-specific work (RFID
 * polling, card dispatch, heartbeats), exactly like `firmware/main/main.c`
 * sequences them for a controller.
 *
 * The rules that matter, and that the previous flat retry loop broke:
 *   1. A pairing *claim* is not a pairing. Credentials are persisted, MQTT must
 *      authenticate and the Worker must confirm the board before anything is
 *      reported as paired.
 *   2. The temporary interfaces (BLE + setup AP) stay reachable until that
 *      verification succeeds. An unverified board is exactly the board a user
 *      needs to reach again.
 *   3. Every interface change goes through `hc_prov_plan_interfaces`, so no exit
 *      path can forget to close BLE or the AP.
 *   4. Retries back off (2s → 60s) and always report the real failing stage.
 */

static homecore_config_t s_config;
static hc_prov_state_t s_prov_state;
static hc_prov_button_tracker_t s_btn_tracker;

/** BLE reply grace window after a final status notification. */
static uint32_t s_ble_close_grace_ms = 0;
/** Throttles BLE bring-up retries (0 = retry on the next tick). */
static uint32_t s_ble_open_backoff_ms = 0;
static uint8_t s_ble_open_failures = 0;
/** True between a Wi-Fi-only apply and its cloud confirmation. */
static bool s_waiting_wifi_confirm = false;
/** True between a claim and MQTT authentication. */
static bool s_waiting_mqtt_confirm = false;
/** True while a local-page save waits for the Worker to confirm the board. */
static bool s_portal_save_pending = false;
static uint32_t s_portal_confirm_ms = 0;
/** Elapsed time inside the current MQTT verification window. */
static uint32_t s_mqtt_verify_ms = 0;
/** Set while re-entering NORMAL after a provisioning session. */
static bool s_pending_relink = false;
/** Consecutive failed pairing claims, for the backoff window. */
static uint32_t s_pair_retry_count = 0;
/** Earliest time (ms, wrapping-safe) the next claim may be attempted. */
static uint32_t s_pair_next_try_ms = 0;

/** Last heartbeat outcome, for the BLE/portal recovery snapshot. */
static bool s_backend_ok = false;
static uint32_t s_last_hb_ok_ms = 0;

static uint32_t monotonic_ms(void) {
    return (uint32_t)(esp_timer_get_time() / 1000LL);
}

static bool time_reached(uint32_t now_ms, uint32_t deadline_ms) {
    return (int32_t)(now_ms - deadline_ms) >= 0;
}

static void init_recovery_button(void) {
    gpio_config_t btn_cfg = {
        .pin_bit_mask = (1ULL << HOMECORE_BOOT_BUTTON_GPIO),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    gpio_config(&btn_cfg);
}

static bool boot_button_pressed(void) {
    return gpio_get_level((gpio_num_t)HOMECORE_BOOT_BUTTON_GPIO) == 0;
}

/**
 * Samples the BOOT button *after* it has been configured as a pulled-up input.
 *
 * The previous Access image read the pin before `init_recovery_button()`, i.e.
 * before the internal pull-up existed. On a board whose BOOT/strap pin is not
 * externally pulled up (several compact ESP32-C3/C6 modules are not) that read
 * returns 0 and the board booted into Recovery Mode on every single power-up:
 * BLE and the setup AP stayed up forever (radio coexistence = continuous extra
 * current and heat) and every pairing attempt carried a physical-confirmation
 * token the Worker rejects. A real press still reads 0, twice, 200 ms apart;
 * a floating pin reads 1 once the pull-up is enabled.
 */
static bool boot_button_held_at_start(void) {
    init_recovery_button();
    if (!boot_button_pressed()) return false;
    vTaskDelay(pdMS_TO_TICKS(200));
    return boot_button_pressed();
}

static void note_backend_result(esp_err_t err) {
    s_backend_ok = (err == ESP_OK);
    if (s_backend_ok) {
        s_last_hb_ok_ms = monotonic_ms();
    }
}

/**
 * True once the Worker has actually confirmed this board: a successful
 * authenticated heartbeat (Access always uses MQTT + HTTPS, so its backend check
 * is the heartbeat round-trip, not a telemetry guess).
 */
static bool backend_confirmed(void) {
    return s_backend_ok && s_last_hb_ok_ms != 0;
}

/** Resets every per-session confirmation flag; used when a session ends. */
static void clear_session_flags(void) {
    s_waiting_wifi_confirm = false;
    s_waiting_mqtt_confirm = false;
    s_portal_save_pending = false;
    s_portal_confirm_ms = 0;
    s_mqtt_verify_ms = 0;
}

/**
 * Applies the difference between the provisioning mode and what is running.
 *
 * This is the single owner of "open both, close both": entering recovery,
 * leaving it, a portal save and a timed-out session all end up here, so an
 * interface cannot be left behind by an exit path that forgot about it.
 */
static bool apply_interface_plan(void) {
    const hc_prov_iface_plan_t plan = hc_prov_plan_interfaces(
        &s_prov_state,
        hc_ble_prov_is_active(),
        hc_ble_prov_is_mem_released(),
        hc_wifi_is_portal_ap_active()
    );

    if (plan.restart_required) {
        s_config.recovery_boot_req = true;
        hc_nvs_save_config(&s_config);
        ESP_LOGW(TAG, "Restarting to re-initialise BLE for the access recovery session (config preserved)");
        vTaskDelay(pdMS_TO_TICKS(400));
        esp_restart();
        return true;
    }

    if (plan.open_ble && s_ble_open_backoff_ms == 0) {
        esp_err_t err = hc_ble_prov_start(&s_config, s_prov_state.mode);
        if (err == ESP_OK) {
            s_ble_open_failures = 0;
        } else {
            if (s_ble_open_failures < 3) s_ble_open_failures++;
            s_ble_open_backoff_ms = 5000U;
            if (s_ble_open_failures == 3) {
                ESP_LOGE(
                    TAG,
                    "BLE provisioning could not start (%s); use the setup AP or USB, then restart the board",
                    esp_err_to_name(err)
                );
            } else {
                ESP_LOGW(TAG, "BLE provisioning unavailable (%s); retrying", esp_err_to_name(err));
            }
        }
    } else if (plan.open_ble && s_ble_open_backoff_ms > 0) {
        s_ble_open_backoff_ms -= (s_ble_open_backoff_ms > 500U) ? 500U : s_ble_open_backoff_ms;
    } else if (!plan.open_ble) {
        s_ble_open_failures = 0;
        s_ble_open_backoff_ms = 0;
    }

    if (plan.close_ble && s_ble_close_grace_ms == 0) {
        hc_ble_prov_stop_and_reclaim();
    }
    if (plan.open_ap) {
        hc_wifi_start_portal_ap(&s_config);
    }
    if (plan.close_ap) {
        hc_wifi_stop_portal_ap();
    }
    return false;
}

static void enter_recovery_mode(void) {
    const bool was_recovery = (s_prov_state.mode == HC_PROV_MODE_RECOVERY);
    hc_prov_enter_recovery(&s_prov_state);
    hc_ble_prov_set_mode(HC_PROV_MODE_RECOVERY);
    s_ble_close_grace_ms = 0;
    clear_session_flags();
    if (!was_recovery) {
        ESP_LOGW(
            TAG,
            "Access recovery open for %u minutes (BLE + setup AP)",
            HC_PROV_RECOVERY_TIMEOUT_MS / 60000U
        );
    }
    apply_interface_plan();
}

/**
 * Leaves the provisioning session.
 *
 * Closing the temporary interfaces is not enough to be healthy: the reader must
 * get its MQTT session back so card events keep flowing. RFID polling is never
 * paused for this — it runs every tick regardless of provisioning state.
 */
static void exit_provisioning_session(bool keep_grace_for_ble_reply) {
    const bool leaving = (s_prov_state.mode == HC_PROV_MODE_RECOVERY);
    hc_prov_exit_recovery(&s_prov_state);
    hc_ble_prov_set_mode(s_prov_state.mode);
    s_ble_close_grace_ms = keep_grace_for_ble_reply ? 1000U : 0;
    clear_session_flags();
    apply_interface_plan();
    if (leaving) {
        ESP_LOGI(
            TAG,
            "Access recovery closed; mode=%s",
            s_prov_state.mode == HC_PROV_MODE_NORMAL ? "normal" : "unprovisioned"
        );
    }
    s_pending_relink = true;
}

/** Restores the MQTT transport after a provisioning session. */
static void resume_cloud_after_provisioning(void) {
    if (!s_pending_relink) return;
    s_pending_relink = false;
    if (!s_config.paired) return;
    if (!hc_mqtt_is_started()) {
        hc_mqtt_start(&s_config);
    } else if (!hc_mqtt_is_connected()) {
        hc_mqtt_trigger_reconnect();
    }
}

/**
 * Finishes a provisioning session that the cloud has now confirmed.
 *
 * `state_str` is what the waiting browser last needs: only a session that
 * reached MQTT authentication and a Worker heartbeat offers "paired".
 */
static void complete_provisioning_session(const char *state_str, const char *ip_str) {
    if (hc_ble_prov_is_active()) {
        hc_ble_prov_update_status(state_str, true, s_config.paired, hc_mqtt_is_connected(), ip_str, NULL);
    }
    s_mqtt_verify_ms = 0;
    hc_prov_on_pairing_completed(&s_prov_state);
    exit_provisioning_session(hc_ble_prov_is_active());
    resume_cloud_after_provisioning();
}

static hc_access_progress_t current_progress(bool wifi_connected, bool mqtt_connected);

/**
 * Publishes what this board knows to the local recovery console (USB / BLE /
 * portal). The stage token is the same one the stage machine uses, so the page
 * and the BLE notification cannot disagree about "what is happening now".
 */
static void publish_access_snapshot(bool wifi_connected, const char *ip_str, bool mqtt_connected) {
    hc_recovery_snapshot_t snap;
    hc_rec_snapshot_init(&snap);

    hc_copy_str(snap.board_slug, sizeof(snap.board_slug), HOMECORE_BOARD_SLUG);
    hc_copy_str(snap.chip, sizeof(snap.chip), CONFIG_IDF_TARGET);
    hc_copy_str(snap.fw_version, sizeof(snap.fw_version), hc_get_runtime_fw_version());
    char uid[24] = {0};
    hc_wifi_get_mac_uid(uid, sizeof(uid));
    hc_copy_str(snap.hardware_uid, sizeof(snap.hardware_uid), uid);

    const char *mode = "normal";
    if (s_prov_state.mode == HC_PROV_MODE_RECOVERY) {
        mode = "recovery";
    } else if (s_prov_state.mode == HC_PROV_MODE_UNPROVISIONED) {
        mode = "unprovisioned";
    }
    hc_copy_str(snap.mode, sizeof(snap.mode), mode);

    snap.paired = s_config.paired;
    snap.has_wifi = HC_BOARD_HAS_WIFI != 0;
    snap.has_ble = HC_BOARD_HAS_BLE_PROVISIONING != 0;
    snap.physical_confirmed = s_config.physical_confirmed;
    snap.recovery_supported = true;
    snap.wifi_connected = wifi_connected;
    snap.mqtt_connected = mqtt_connected;
    snap.backend_ok = backend_confirmed();
    snap.backend_reachable = s_backend_ok;
    snap.backend_authenticated = s_backend_ok && s_config.paired;
    if (ip_str) hc_copy_str(snap.ip, sizeof(snap.ip), ip_str);
    hc_copy_str(snap.backend_url, sizeof(snap.backend_url), s_config.backend_url);
    hc_copy_str(snap.wifi_ssid, sizeof(snap.wifi_ssid), s_config.wifi_ssid);
    const char *werr = hc_wifi_get_last_error();
    if (werr) hc_copy_str(snap.wifi_last_error, sizeof(snap.wifi_last_error), werr);
    const char *merr = hc_mqtt_get_last_error();
    if (merr) hc_copy_str(snap.mqtt_last_error, sizeof(snap.mqtt_last_error), merr);

    const hc_access_progress_t progress = current_progress(wifi_connected, mqtt_connected);
    hc_copy_str(snap.provisioning_stage, sizeof(snap.provisioning_stage),
                hc_access_stage_name(progress.stage));

    /* Why the claim/MQTT/backend step failed, from the pairing client. Without
     * this the local page could only say "not verified", which is the same
     * message for an expired code, a refused broker login and a dead uplink. */
    const hc_pairing_diagnostics_t *pdiag = hc_pairing_get_diagnostics();
    if (pdiag) {
        snap.pairing_failing = pdiag->failing;
        snap.pairing_code_cleared = pdiag->code_cleared;
        snap.pairing_http_status = pdiag->http_status;
        snap.pairing_attempts = (unsigned)pdiag->attempt_count;
        hc_copy_str(snap.pairing_stage, sizeof(snap.pairing_stage), pdiag->stage);
        hc_copy_str(snap.pairing_reason, sizeof(snap.pairing_reason), pdiag->reason);
        hc_copy_str(
            snap.pairing_message,
            sizeof(snap.pairing_message),
            pdiag->message[0] ? pdiag->message : pdiag->firmware_message
        );
        snap.pairing_retry_supported = !pdiag->code_cleared;
    }

    hc_recovery_publish_snapshot(&snap);
}

/** Current stage from live state, used for BLE notifications and the page. */
static hc_access_progress_t current_progress(bool wifi_connected, bool mqtt_connected) {
    hc_access_progress_input_t pin;
    memset(&pin, 0, sizeof(pin));
    pin.session_active = (s_prov_state.mode != HC_PROV_MODE_NORMAL);
    pin.has_wifi_credentials =
        (strlen(s_config.wifi_ssid) > 0 && strlen(s_config.backend_url) > 0);
    pin.has_pair_code = (strlen(s_config.pending_pair_code) == 6);
    pin.wifi_connected = wifi_connected;
    pin.paired = s_config.paired;
    pin.mqtt_started = hc_mqtt_is_started();
    pin.mqtt_connected = mqtt_connected;
    pin.backend_ok = backend_confirmed();
    pin.portal_save_pending =
        (s_portal_save_pending || s_waiting_wifi_confirm || s_waiting_mqtt_confirm);
    pin.mqtt_verify_timed_out = (s_mqtt_verify_ms >= 8000U);
    pin.wifi_failed = (!wifi_connected && pin.has_wifi_credentials);
    return hc_access_evaluate_progress(&pin);
}

static void dispatch_scan_event_to_cloud(const hc_access_scan_decision_t *dec) {
    cJSON *ev = cJSON_CreateObject();
    if (!ev) return;

    cJSON_AddStringToObject(ev, "eventId", dec->event_id);
    cJSON_AddStringToObject(ev, "cardUid", dec->formatted_uid);
    cJSON_AddStringToObject(ev, "cardTech", "iso14443a_uid");
    cJSON_AddStringToObject(ev, "firmwareFamily", HOMECORE_FIRMWARE_FAMILY);
    cJSON_AddStringToObject(ev, "firmwareVersion", hc_get_runtime_fw_version());
    if (dec->is_enrollment_scan && dec->enroll_session_id[0] != '\0') {
        cJSON_AddStringToObject(ev, "enrollmentSessionId", dec->enroll_session_id);
    }

    char *payload = cJSON_PrintUnformatted(ev);
    cJSON_Delete(ev);
    if (!payload) return;

    // Single authoritative delivery: authenticated HTTPS to the Worker
    // (/api/device/project/scan). The Worker deduplicates by
    // (project_id, event_id) and returns the verified result in the HTTPS
    // response. There is deliberately no MQTT copy of the scan event: the
    // Worker has no consumer for it, and a second path could only create
    // duplicate attendance records. (The Worker still echoes the result to
    // the board over MQTT as a fallback; the firmware deduplicates that
    // echo by event_id in hc_access_on_backend_result.)
    char *resp_buf = NULL;
    esp_err_t http_err = hc_http_post_authenticated_json(
        &s_config,
        "/api/device/project/scan",
        payload,
        &resp_buf
    );
    cJSON_free(payload);

    cJSON *resp = (http_err == ESP_OK && resp_buf) ? cJSON_Parse(resp_buf) : NULL;
    note_backend_result(http_err);
    if (resp) {
        cJSON *acc_j = cJSON_GetObjectItem(resp, "accepted");
        cJSON *tone_j = cJSON_GetObjectItem(resp, "buzzerTone");
        cJSON *l1_j = cJSON_GetObjectItem(resp, "displayLine1");
        cJSON *l2_j = cJSON_GetObjectItem(resp, "displayLine2");

        hc_buzzer_pattern_t buzz = HC_BUZZER_NONE;
        bool matched = false;
        hc_access_lock();
        matched = hc_access_on_backend_result(
            hc_access_runtime_ptr(),
            dec->event_id,
            cJSON_IsBool(acc_j) && cJSON_IsTrue(acc_j),
            cJSON_IsString(tone_j) ? tone_j->valuestring : NULL,
            cJSON_IsString(l1_j) ? l1_j->valuestring : NULL,
            cJSON_IsString(l2_j) ? l2_j->valuestring : NULL,
            monotonic_ms(),
            &buzz
        );
        hc_access_unlock();

        if (matched && buzz != HC_BUZZER_NONE) {
            hc_access_buzzer_play(buzz);
        }
        cJSON_Delete(resp);
    } else {
        hc_buzzer_pattern_t buzz = HC_BUZZER_NONE;
        bool matched = false;
        hc_access_lock();
        matched = hc_access_on_backend_result(
            hc_access_runtime_ptr(),
            dec->event_id,
            false,
            "offline_error",
            "Server Error",
            "Tap Card Again",
            monotonic_ms(),
            &buzz
        );
        hc_access_unlock();

        if (matched && buzz != HC_BUZZER_NONE) {
            hc_access_buzzer_play(buzz);
        }
    }
    free(resp_buf);
}

static void execute_and_report_hardware_test(const char *req_id) {
    cJSON *report = cJSON_CreateObject();
    if (!report) return;
    if (req_id && req_id[0] != '\0') {
        cJSON_AddStringToObject(report, "requestId", req_id);
    }
    hc_access_run_hardware_self_test(report);

    char *payload = cJSON_PrintUnformatted(report);
    cJSON_Delete(report);
    if (!payload) return;

    hc_http_post_authenticated_json(
        &s_config,
        "/api/device/project/hardware-test-ack",
        payload,
        NULL
    );
    cJSON_free(payload);
}

/**
 * One supervision step of a pairing claim.
 *
 * Success here means *credentials were accepted and stored*. It is deliberately
 * reported as `pairing`, never `paired`: MQTT authentication and a Worker
 * heartbeat are the only evidence that the board is really connected, and they
 * are checked by the caller on later ticks.
 */
static void attempt_pairing_claim(uint32_t now_ms, const char *ip_str) {
    if (!time_reached(now_ms, s_pair_next_try_ms)) return;

    if (hc_ble_prov_is_active()) {
        const hc_access_progress_t p = current_progress(true, hc_mqtt_is_connected());
        hc_ble_prov_update_status(
            hc_access_stage_ble_state(p.stage), true, false, false, ip_str, p.message);
    }
    ESP_LOGI(TAG, "Claiming pairing code with HomecoreOS (attempt %u)", (unsigned)(s_pair_retry_count + 1));

    if (hc_pairing_claim_if_needed(&s_config) == ESP_OK) {
        s_pair_retry_count = 0;
        s_pair_next_try_ms = 0;
        s_waiting_mqtt_confirm = true;
        s_mqtt_verify_ms = 0;
        // Credentials exist now; the broker has not accepted them yet.
        if (!hc_mqtt_is_started()) {
            hc_mqtt_start(&s_config);
        } else {
            hc_mqtt_trigger_reconnect();
        }
        if (hc_ble_prov_is_active()) {
            hc_ble_prov_update_status("pairing", true, true, false, ip_str, NULL);
        }
        return;
    }

    // The Worker refused, the network was down, or the code is stale. The code
    // is only cleared by the pairing client on a definitive rejection, so a
    // transient failure keeps it and retries with backoff.
    s_pair_retry_count++;
    const uint32_t backoff = hc_prov_wifi_backoff_ms(s_pair_retry_count);
    s_pair_next_try_ms = now_ms + backoff;
    ESP_LOGW(TAG, "Pairing claim failed; retrying in %u ms", (unsigned)backoff);
    if (hc_ble_prov_is_active()) {
        const bool still_has_code = (strlen(s_config.pending_pair_code) == 6);
        const hc_pairing_diagnostics_t *diag = hc_pairing_get_diagnostics();
        /* Explicit precision, not just a bigger buffer: `diag->stage` is 40
         * bytes and `diag->message` 128, so an unbounded "%s" pair cannot be
         * proven to fit a fixed buffer and ESP-IDF compiles with
         * -Werror=format-truncation. The tail of a long Worker sentence is
         * worth losing; a failed build is not. */
        char msg[224];
        if (still_has_code) {
            /* Name the failing stage: "did not accept yet" hid the difference
             * between a code the Worker refused transiently and a broker/network
             * problem the user could have fixed. */
            snprintf(msg, sizeof(msg), "Not verified yet (%.39s): %.120s Retrying in %u s.",
                     (diag && diag->stage[0]) ? diag->stage : "pairing",
                     (diag && diag->message[0]) ? diag->message : "HomecoreOS did not answer.",
                     (unsigned)(backoff / 1000U));
        } else {
            snprintf(msg, sizeof(msg), "%.120s",
                     (diag && diag->message[0])
                         ? diag->message
                         : "Pairing code rejected or expired. Generate a new code in HomecoreOS.");
        }
        hc_ble_prov_update_status(
            still_has_code ? "pairing" : "error", true, false, false, ip_str, msg);
    }
}

void app_main(void) {
    ESP_LOGI(
        TAG,
        "=== Booting HomecoreOS-Access Firmware v%s (Board: %s, Partition: %s) ===",
        hc_get_runtime_fw_version(),
        HOMECORE_BOARD_SLUG,
        HOMECORE_PARTITION_SCHEME
    );

    ESP_ERROR_CHECK(hc_nvs_init());
    ESP_ERROR_CHECK(hc_nvs_load_config(&s_config));
    hc_nvs_ensure_identity_key(&s_config);
    hc_nvs_ensure_setup_pin(&s_config);

    hc_prov_button_tracker_reset(&s_btn_tracker);

    const bool boot_held_at_start = boot_button_held_at_start();
    hc_prov_boot_input_t boot_in = {
        .has_wifi = (HC_BOARD_HAS_WIFI != 0),
        .has_ble = (HC_BOARD_HAS_BLE_PROVISIONING != 0),
        .paired = s_config.paired,
        .has_wifi_ssid = (strlen(s_config.wifi_ssid) > 0),
        .has_backend_url = (strlen(s_config.backend_url) > 0),
        .has_pending_pair_code = (strlen(s_config.pending_pair_code) == 6),
        .recovery_requested = (s_config.recovery_boot_req || boot_held_at_start),
    };
    hc_prov_init_state(&s_prov_state, &boot_in);
    if (s_config.recovery_boot_req) {
        hc_nvs_set_recovery_boot_req(false);
        s_config.recovery_boot_req = false;
    }
    if (boot_in.recovery_requested) {
        /* A held BOOT button is the proof-of-possession for recovery. Persist it
         * before any radio starts so a reboot mid-session returns here instead
         * of silently dropping the physical confirmation. */
        s_config.physical_confirmed = true;
        s_config.recovery_mode = true;
        /* The Worker's physicalConfirmationMethod enum is
         * button_press|local_portal|ble_recovery|recovery_console. The old
         * `boot_button` token failed the whole request during validation, so
         * the board was told "pairing failed" with no usable reason. */
        hc_copy_str(s_config.confirm_method, sizeof(s_config.confirm_method), "button_press");
        hc_nvs_save_config(&s_config);
    }

    /* Namespaces this boot's attendance event ids: hc_access_runtime_init()
     * folds it into every generated event_id so an event replayed or retried
     * after a reboot can never collide with one from an earlier session. It is
     * unrelated to console output; the firmware keeps no log state. */
    uint32_t session_id = esp_random();
    if (session_id == 0) session_id = 1;
    ESP_ERROR_CHECK(hc_access_bridge_init(session_id));

    /* The station comes up either way. The setup AP is only requested when the
     * board is not in NORMAL mode — and from then on the supervisor owns it. */
    const bool allow_portal = (s_prov_state.mode != HC_PROV_MODE_NORMAL);
    hc_wifi_start(&s_config, allow_portal);
    hc_recovery_console_start(&s_config);

    if (s_prov_state.mode != HC_PROV_MODE_NORMAL) {
        hc_ble_prov_start(&s_config, s_prov_state.mode);
    } else {
        hc_ble_prov_release_unused_at_boot();
    }
    hc_ble_prov_set_mode(s_prov_state.mode);
    apply_interface_plan();

    hc_ota_process_boot_validation(&s_config);

    uint32_t last_hb_ms = 0;
    bool initial_cfg_synced = false;
    bool prev_wifi_connected = false;
    bool prev_mqtt_connected = false;

    /* The heartbeat reports this loop's remaining stack; it is the task whose
     * overflow would take the reader down. */
    hc_runtime_health_bind_task();

    while (1) {
        vTaskDelay(pdMS_TO_TICKS(500));
        uint32_t now_ms = monotonic_ms();

        /* 0. Keep the mode decision honest about what NVS actually holds: a
         *    Wi-Fi/URL setup arriving over BLE or the portal must change whether
         *    the board still considers itself unprovisioned. */
        hc_prov_note_stored_config(
            &s_prov_state,
            strlen(s_config.wifi_ssid) > 0,
            strlen(s_config.backend_url) > 0
        );

        /* 1. Physical BOOT button: 3s..10s release = recovery, >=10s = factory
         *    reset. Ordinary repair never requires the 10s reset. */
        bool btn_pressed = boot_button_pressed();
        bool just_armed = false;
        hc_prov_boot_btn_action_t btn_act = hc_prov_button_step(
            &s_btn_tracker,
            btn_pressed,
            500U,
            &just_armed
        );
        if (just_armed) {
            ESP_LOGW(TAG, "BOOT held 3s: release for recovery, or keep holding to 10s for factory reset");
        }
        if (btn_act == HC_BOOT_BTN_FACTORY_RESET) {
            ESP_LOGW(TAG, "BOOT held 10s: factory reset requested (pairing, credentials and identity erased)");
            hc_nvs_factory_reset();
            vTaskDelay(pdMS_TO_TICKS(300));
            esp_restart();
        } else if (btn_act == HC_BOOT_BTN_RECOVERY) {
            s_config.recovery_mode = true;
            s_config.physical_confirmed = true;
            hc_copy_str(s_config.confirm_method, sizeof(s_config.confirm_method), "button_press");
            hc_nvs_save_config(&s_config);
            enter_recovery_mode();
        }

        /* 2. Credentials handed over over BLE. Persisted before any network
         *    change, then applied; confirmation happens further down. */
        hc_ble_apply_kind_t ble_act = hc_ble_prov_consume_pending_apply();
        if (ble_act != HC_BLE_APPLY_NONE) {
            clear_session_flags();
            s_pair_retry_count = 0;
            s_pair_next_try_ms = 0;
            if (ble_act == HC_BLE_APPLY_WIFI_ONLY || ble_act == HC_BLE_APPLY_WIFI_AND_PAIR) {
                hc_wifi_apply_new_credentials(&s_config, s_config.wifi_ssid, s_config.wifi_pass);
                if (ble_act == HC_BLE_APPLY_WIFI_ONLY && s_config.paired) {
                    s_waiting_wifi_confirm = true;
                }
                /* The PASSWORD/SSID are stored (NVS) before anything is applied;
                 * say so, and say that pairing is *not* claimed yet. */
                if (hc_ble_prov_is_active()) {
                    hc_ble_prov_update_status(
                        "connecting_wifi",
                        false,
                        s_config.paired,
                        false,
                        NULL,
                        "Settings saved on the board; joining the Wi-Fi network");
                }
            }
        }

        /* 3. The local page stored Wi-Fi / URL / code: "Save and Restart" is a
         *    settings change, not a pairing. Confirm it in the cloud before the
         *    portal disappears. */
        if (hc_wifi_take_portal_saved()) {
            s_portal_save_pending = true;
            s_portal_confirm_ms = 0;
            s_backend_ok = false;
            s_last_hb_ok_ms = 0;
            if (hc_ble_prov_is_active()) {
                const hc_access_progress_t p = current_progress(false, false);
                hc_ble_prov_update_status(
                    hc_access_stage_ble_state(p.stage),
                    false,
                    s_config.paired,
                    false,
                    NULL,
                    "Settings saved on the local page; verifying the connection"
                );
            }
        }

        /* 4. Recovery window (15 minutes) without erasing saved settings. */
        bool rec_timed_out = false;
        if (hc_prov_tick(&s_prov_state, 500U, &rec_timed_out) && rec_timed_out) {
            if (s_prov_state.mode != HC_PROV_MODE_NORMAL) {
                ESP_LOGW(TAG, "Recovery window expired; BLE/AP stay up while this board still needs setup");
                clear_session_flags();
                hc_ble_prov_set_mode(s_prov_state.mode);
                apply_interface_plan();
            } else {
                exit_provisioning_session(false);
                resume_cloud_after_provisioning();
            }
        }

        /* 5. BLE reply grace and deferred restart requested over BLE. */
        if (s_ble_close_grace_ms > 0) {
            s_ble_close_grace_ms = (s_ble_close_grace_ms > 500U) ? s_ble_close_grace_ms - 500U : 0;
        }
        if (hc_recovery_restart_pending()) {
            vTaskDelay(pdMS_TO_TICKS(300));
            hc_recovery_apply_pending_restart();
        }

        /* 6. Converge the temporary interfaces on the current mode. */
        apply_interface_plan();

        /* 7. RFID keeps working in every mode: a card tapped while the board is
         *    being provisioned must still be read and decided (offline decisions
         *    are part of access_logic, not of provisioning). */
        if (hc_access_is_rc522_ready()) {
            uint8_t raw_uid[10] = {0};
            size_t uid_len = 0;
            if (hc_rc522_poll_uid(raw_uid, sizeof(raw_uid), &uid_len)) {
                hc_access_scan_decision_t dec;
                const bool wifi_ok = hc_wifi_is_connected();
                const bool mqtt_ok = hc_mqtt_is_connected();
                hc_access_lock();
                hc_access_on_raw_uid(
                    hc_access_runtime_ptr(),
                    raw_uid,
                    uid_len,
                    now_ms,
                    s_config.paired,
                    wifi_ok,
                    wifi_ok && mqtt_ok,
                    &dec
                );
                hc_access_unlock();

                if (dec.immediate_buzzer != HC_BUZZER_NONE) {
                    hc_access_buzzer_play(dec.immediate_buzzer);
                }

                if (dec.action == HC_ACCESS_SCAN_SEND_TO_BACKEND) {
                    hc_access_display_render_if_changed(dec.line1, dec.line2);
                    dispatch_scan_event_to_cloud(&dec);
                }
            }
        }

        /* 8. Connectivity. Wi-Fi failures are reported with the real reason from
         *    the driver instead of a generic timeout. */
        const bool wifi_now = hc_wifi_is_connected();
        if (!wifi_now) {
            if (prev_wifi_connected) {
                ESP_LOGW(TAG, "Wi-Fi link lost; the setup AP and BLE remain available for diagnostics");
            }
            prev_wifi_connected = false;
            const char *werr = hc_wifi_get_last_error();
            if (hc_ble_prov_is_active()) {
                const hc_access_progress_t p = current_progress(false, false);
                hc_ble_prov_update_status(
                    hc_access_stage_ble_state(p.stage),
                    false,
                    s_config.paired,
                    false,
                    NULL,
                    (werr && strlen(werr) > 0) ? werr : p.message
                );
            }
            hc_ota_process_boot_validation(&s_config);
            // Local decisions and display keep running while offline.
            char l1[HC_ACCESS_DISPLAY_LINE_MAX];
            char l2[HC_ACCESS_DISPLAY_LINE_MAX];
            hc_access_lock();
            hc_buzzer_pattern_t offline_buzz = hc_access_tick(
                hc_access_runtime_ptr(), now_ms, s_config.paired, false, false);
            hc_copy_str(l1, sizeof(l1), hc_access_runtime_ptr()->display_line1);
            hc_copy_str(l2, sizeof(l2), hc_access_runtime_ptr()->display_line2);
            hc_access_unlock();
            if (offline_buzz != HC_BUZZER_NONE) {
                hc_access_buzzer_play(offline_buzz);
            }
            hc_access_display_render_if_changed(l1, l2);
            publish_access_snapshot(false, NULL, false);
            continue;
        }

        if (!prev_wifi_connected) {
            ESP_LOGI(TAG, "Wi-Fi connected; verifying the HomecoreOS connection");
            prev_wifi_connected = true;
        }

        char ip_str[20] = {0};
        hc_net_get_sta_ip(ip_str, sizeof(ip_str));

        /* The local page (and USB/BLE console) is answered from this snapshot;
         * publish before the cloud work so it never shows a stale stage. */
        publish_access_snapshot(true, ip_str, hc_mqtt_is_connected());

        /* 8a. An explicit user retry (local page, BLE console, recovery
         *     console) brings the next claim forward. Only the user's own
         *     request does this: automatic retries keep their backoff so a
         *     flapping uplink cannot turn into a request flood. */
        if (hc_pairing_take_retry_request()) {
            s_pair_next_try_ms = 0;
            s_pair_retry_count = 0;
            ESP_LOGI(TAG, "Pairing retry requested by the user");
        }

        /* 9. Pairing. A never-paired board with a queued code claims it with
         *    bounded backoff; a paired board starts MQTT. Neither closes the
         *    temporary interfaces — that requires verification below. */
        if (!s_config.paired && strlen(s_config.pending_pair_code) == 6) {
            attempt_pairing_claim(now_ms, ip_str);
        } else if (s_config.paired && !hc_mqtt_is_started()) {
            hc_mqtt_start(&s_config);
        } else if (s_config.paired && !hc_mqtt_is_connected()) {
            hc_mqtt_trigger_reconnect();
        }

        const bool mqtt_now = hc_mqtt_is_connected();
        if (!prev_mqtt_connected && mqtt_now) {
            /* MQTT authenticated. This is the first honest "connected" moment;
             * the Worker heartbeat below is the second. */
            ESP_LOGI(TAG, "MQTT authenticated with HomecoreOS broker");
            if (hc_ble_prov_is_active()) {
                const hc_access_progress_t p = current_progress(true, true);
                hc_ble_prov_update_status(
                    hc_access_stage_ble_state(p.stage), true, s_config.paired, true, ip_str,
                    p.message);
            }
        }
        prev_mqtt_connected = mqtt_now;

        /* 10. Cloud verification of whatever was just configured. Only after
         *     MQTT authenticates *and* the Worker answers a heartbeat does the
         *     session count as finished and the temporary interfaces close. */
        const bool verifying =
            s_waiting_mqtt_confirm || s_waiting_wifi_confirm || s_portal_save_pending;
        if (verifying) {
            s_mqtt_verify_ms += 500U;

            if (s_portal_save_pending) s_portal_confirm_ms += 500U;

            const bool need_mqtt = (s_config.paired || s_waiting_mqtt_confirm);
            const bool transport_ready = mqtt_now || !need_mqtt;

            if (transport_ready && s_mqtt_verify_ms >= 500U) {
                const esp_err_t hb = hc_http_post_heartbeat(&s_config);
                note_backend_result(hb);
                if (hb == ESP_OK && s_config.paired && mqtt_now) {
                    ESP_LOGI(TAG, "Board verified by HomecoreOS (MQTT + backend); closing temporary interfaces");
                    hc_pairing_note_verified();
                    complete_provisioning_session("paired", ip_str);
                } else if (hb == ESP_OK && !need_mqtt && s_config.paired) {
                    /* Wi-Fi-only repair on an already-paired board: the
                     * heartbeat is the confirmation, pairing was never touched. */
                    ESP_LOGI(TAG, "Wi-Fi repair verified by HomecoreOS; pairing preserved");
                    if (hc_ble_prov_is_active()) {
                        hc_ble_prov_update_status("wifi_connected", true, true, mqtt_now, ip_str, NULL);
                    }
                    s_waiting_wifi_confirm = false;
                    s_portal_save_pending = false;
                    s_portal_confirm_ms = 0;
                    s_mqtt_verify_ms = 0;
                    hc_prov_on_wifi_reconfigured(
                        &s_prov_state,
                        strlen(s_config.wifi_ssid) > 0,
                        strlen(s_config.backend_url) > 0
                    );
                    exit_provisioning_session(hc_ble_prov_is_active());
                    resume_cloud_after_provisioning();
                } else if (hb != ESP_OK && s_portal_save_pending && s_portal_confirm_ms < 180000U) {
                    /* Saved but not yet reachable: say so, keep the portal up,
                     * and keep trying for three minutes. */
                    if (hc_ble_prov_is_active()) {
                        hc_ble_prov_update_status(
                            "wifi_connected", true, s_config.paired, mqtt_now, ip_str,
                            "Settings saved; HomecoreOS has not confirmed the board yet"
                        );
                    }
                }
            }

            const bool verify_expired =
                (!s_portal_save_pending && s_mqtt_verify_ms >= 8000U) ||
                (s_portal_save_pending && s_portal_confirm_ms >= 180000U);

            if (verify_expired && s_waiting_mqtt_confirm) {
                s_waiting_mqtt_confirm = false;
                s_mqtt_verify_ms = 0;
                const char *mqtt_err = hc_mqtt_get_last_error();
                const char *msg = (mqtt_err && strlen(mqtt_err) > 0)
                                      ? mqtt_err
                                      : "MQTT authentication or broker connection failed";
                ESP_LOGE(TAG, "Pairing claimed but MQTT did not authenticate: %s", msg);
                /* Keep the pairing code (it was accepted) and publish *this*
                 * stage: a user who sees "pairing code rejected" for a broker
                 * credential problem generates new codes forever. */
                hc_pairing_note_mqtt_failure(
                    "mqtt_auth_failed",
                    (mqtt_err && strlen(mqtt_err) > 0) ? mqtt_err : "MQTT connect failed or timed out"
                );
                if (hc_ble_prov_is_active()) {
                    hc_ble_prov_update_status(
                        hc_access_stage_ble_state(HC_ACCESS_STAGE_MQTT_FAILED),
                        true, true, false, ip_str, msg);
                }
                /* Credentials are valid; the broker is not. Keep BLE/AP open so
                 * the user can fix the network instead of factory-resetting. */
            } else if (verify_expired && s_waiting_wifi_confirm) {
                s_waiting_wifi_confirm = false;
                s_mqtt_verify_ms = 0;
                if (hc_ble_prov_is_active()) {
                    hc_ble_prov_update_status(
                        hc_access_stage_ble_state(HC_ACCESS_STAGE_WIFI_FAILED),
                        true, s_config.paired, false, ip_str,
                        "Device unreachable after the Wi-Fi update"
                    );
                }
            } else if (verify_expired && s_portal_save_pending) {
                s_portal_save_pending = false;
                s_portal_confirm_ms = 0;
                ESP_LOGW(TAG, "Local page saved but HomecoreOS never confirmed the board; keeping the portal open");
            }
        }

        /* 10a. A board that was already paired and is simply waiting for the
         *      cloud at boot (power cycle after setup) also needs a confirmation
         *      before it claims "paired" to a console. */
        if (!verifying && s_config.paired && mqtt_now && !backend_confirmed()) {
            const esp_err_t hb = hc_http_post_heartbeat(&s_config);
            note_backend_result(hb);
        }

        /* 11. Config sync, hardware tests, heartbeats and OTA validation. */
        if (s_config.paired && (!initial_cfg_synced || hc_mqtt_consume_sync_request())) {
            if (hc_http_fetch_config(&s_config) == ESP_OK) {
                initial_cfg_synced = true;
            }
        }

        char hw_req_id[48] = {0};
        if (s_config.paired && hc_access_mqtt_consume_hw_test_request(hw_req_id, sizeof(hw_req_id))) {
            execute_and_report_hardware_test(hw_req_id);
        }

        char disp_l1[HC_ACCESS_DISPLAY_LINE_MAX];
        char disp_l2[HC_ACCESS_DISPLAY_LINE_MAX];
        hc_access_lock();
        hc_buzzer_pattern_t tick_buzz = hc_access_tick(
            hc_access_runtime_ptr(),
            now_ms,
            s_config.paired,
            true,
            mqtt_now
        );
        hc_copy_str(disp_l1, sizeof(disp_l1), hc_access_runtime_ptr()->display_line1);
        hc_copy_str(disp_l2, sizeof(disp_l2), hc_access_runtime_ptr()->display_line2);
        hc_access_unlock();

        if (tick_buzz != HC_BUZZER_NONE) {
            hc_access_buzzer_play(tick_buzz);
        }
        hc_access_display_render_if_changed(disp_l1, disp_l2);

        uint32_t hb_interval_ms = (uint32_t)hc_io_get_heartbeat_interval_sec() * 1000U;
        if (hb_interval_ms < 15000U) hb_interval_ms = 45000U;
        if (s_config.paired &&
            (last_hb_ms == 0 || hc_ota_needs_heartbeat() ||
             (uint32_t)(now_ms - last_hb_ms) >= hb_interval_ms)) {
            last_hb_ms = now_ms;
            const esp_err_t hb = hc_http_post_heartbeat(&s_config);
            note_backend_result(hb);
            if (hb == ESP_OK) {
                hc_ota_notify_heartbeat_ok();
            }
        }
    }
}
