#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "access_buzzer.h"
#include "access_config_bridge.h"
#include "access_display.h"
#include "access_logic.h"
#include "access_mqtt.h"
#include "board_log.h"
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

#if !HC_BOARD_HAS_WIFI || !HC_BOARD_HAS_MQTT
#error "HomecoreOS-Access requires a board profile with native Wi-Fi and direct MQTT support."
#endif

static const char *TAG = "hc_access_main";

static homecore_config_t s_config;
static hc_prov_state_t s_prov_state;
static hc_prov_button_tracker_t s_btn_tracker;

static uint32_t monotonic_ms(void) {
    return (uint32_t)(esp_timer_get_time() / 1000LL);
}

static const char *reset_reason_token(esp_reset_reason_t reason) {
    switch (reason) {
        case ESP_RST_POWERON: return "power_on";
        case ESP_RST_EXT: return "external";
        case ESP_RST_SW: return "software";
        case ESP_RST_PANIC: return "panic";
        case ESP_RST_BROWNOUT: return "brownout";
        default: return "other";
    }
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

    // 1. Publish over EMQX TLS MQTT (${topic_prefix}/project/event)
    hc_access_mqtt_publish_project_event(payload);

    // 2. Deliver to authoritative Worker endpoint (/api/device/project/scan)
    //    Worker deduplicates by (project_id, event_id) and returns verified result.
    char *resp_buf = NULL;
    esp_err_t http_err = hc_http_post_authenticated_json(
        &s_config,
        "/api/device/project/scan",
        payload,
        &resp_buf
    );
    cJSON_free(payload);

    cJSON *resp = (http_err == ESP_OK && resp_buf) ? cJSON_Parse(resp_buf) : NULL;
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
        hc_board_log_record(
            HC_BOARD_LOG_KIND_DEVICE,
            (cJSON_IsBool(acc_j) && cJSON_IsTrue(acc_j))
                ? HC_BOARD_LOG_STATUS_EXECUTED
                : HC_BOARD_LOG_STATUS_REJECTED,
            HC_BOARD_LOG_METHOD_MQTT,
            dec->formatted_uid,
            cJSON_IsString(tone_j) ? tone_j->valuestring : "scan",
            dec->event_id
        );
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
        hc_board_log_record(
            HC_BOARD_LOG_KIND_DEVICE,
            HC_BOARD_LOG_STATUS_FAILED,
            HC_BOARD_LOG_METHOD_MQTT,
            dec->formatted_uid,
            "http_error",
            dec->event_id
        );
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

void app_main(void) {
    ESP_LOGI(
        TAG,
        "=== Booting HomecoreOS-Access Firmware v%s (Board: %s, Partition: %s) ===",
        hc_get_runtime_fw_version(),
        HOMECORE_BOARD_SLUG,
        HOMECORE_PARTITION_SCHEME
    );

    uint32_t session_id = esp_random();
    if (session_id == 0) session_id = 1;
    hc_board_log_init(session_id);
    hc_board_log_record(
        HC_BOARD_LOG_KIND_SYSTEM,
        HC_BOARD_LOG_STATUS_BOOT,
        NULL,
        HOMECORE_BOARD_SLUG,
        reset_reason_token(esp_reset_reason()),
        NULL
    );

    ESP_ERROR_CHECK(hc_nvs_init());
    ESP_ERROR_CHECK(hc_nvs_load_config(&s_config));
    hc_nvs_ensure_identity_key(&s_config);
    hc_nvs_ensure_setup_pin(&s_config);

    init_recovery_button();
    hc_prov_button_tracker_reset(&s_btn_tracker);

    bool boot_held_at_start = (gpio_get_level((gpio_num_t)HOMECORE_BOOT_BUTTON_GPIO) == 0);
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

    ESP_ERROR_CHECK(hc_access_bridge_init(session_id));

    bool allow_portal = (s_prov_state.mode != HC_PROV_MODE_NORMAL);
    hc_wifi_start(&s_config, allow_portal);
    hc_recovery_console_start(&s_config);

    if (s_prov_state.mode != HC_PROV_MODE_NORMAL) {
        hc_ble_prov_start(&s_config, s_prov_state.mode);
    } else {
        hc_ble_prov_release_unused_at_boot();
    }

    hc_ota_process_boot_validation(&s_config);

    uint32_t last_hb_ms = 0;
    uint32_t last_pair_try_ms = 0;
    bool initial_cfg_synced = false;

    while (1) {
        uint32_t now_ms = monotonic_ms();

        // 1. BOOT button hold supervisor (3s Recovery Mode / 10s Factory Reset)
        bool btn_pressed = (gpio_get_level((gpio_num_t)HOMECORE_BOOT_BUTTON_GPIO) == 0);
        bool just_armed = false;
        hc_prov_boot_btn_action_t btn_act = hc_prov_button_step(
            &s_btn_tracker,
            btn_pressed,
            80,
            &just_armed
        );
        if (btn_act == HC_BOOT_BTN_RECOVERY) {
            ESP_LOGW(TAG, "3s BOOT hold: entering HomecoreOS-Access Recovery Mode");
            s_config.recovery_mode = true;
            s_config.physical_confirmed = true;
            hc_copy_str(s_config.confirm_method, sizeof(s_config.confirm_method), "boot_button");
            hc_nvs_save_config(&s_config);
            if (HC_BOARD_HAS_BLE_PROVISIONING && hc_ble_prov_is_mem_released()) {
                hc_nvs_set_recovery_boot_req(true);
                vTaskDelay(pdMS_TO_TICKS(150));
                esp_restart();
            }
            hc_prov_enter_recovery(&s_prov_state);
            hc_wifi_start_portal_ap(&s_config);
            hc_ble_prov_start(&s_config, HC_PROV_MODE_RECOVERY);
        } else if (btn_act == HC_BOOT_BTN_FACTORY_RESET) {
            ESP_LOGW(TAG, "10s BOOT hold: performing factory reset");
            hc_nvs_factory_reset();
            vTaskDelay(pdMS_TO_TICKS(250));
            esp_restart();
        }

        // 2. BLE provisioning credential apply hook
        hc_ble_apply_kind_t ble_act = hc_ble_prov_consume_pending_apply();
        if (ble_act != HC_BLE_APPLY_NONE) {
            if (ble_act == HC_BLE_APPLY_WIFI_ONLY || ble_act == HC_BLE_APPLY_WIFI_AND_PAIR) {
                hc_wifi_apply_new_credentials(&s_config, s_config.wifi_ssid, s_config.wifi_password);
            }
            last_pair_try_ms = 0;
        }

        bool wifi_ok = hc_wifi_is_connected();

        // 3. Pairing claim & EMQX TLS MQTT startup
        if (wifi_ok && !s_config.paired && strlen(s_config.pending_pair_code) == 6) {
            if (last_pair_try_ms == 0 || (uint32_t)(now_ms - last_pair_try_ms) >= 4000U) {
                last_pair_try_ms = now_ms;
                if (hc_pairing_claim_if_needed(&s_config) == ESP_OK) {
                    hc_mqtt_start(&s_config);
                    if (hc_wifi_is_portal_ap_active()) {
                        hc_wifi_stop_portal_ap();
                    }
                    if (hc_ble_prov_is_active()) {
                        char ip_str[20] = {0};
                        hc_net_get_sta_ip(ip_str, sizeof(ip_str));
                        hc_ble_prov_update_status("paired", true, true, hc_mqtt_is_connected(), ip_str, NULL);
                    }
                }
            }
        }

        if (wifi_ok && s_config.paired && !hc_mqtt_is_started()) {
            hc_mqtt_start(&s_config);
        }

        bool mqtt_ok = hc_mqtt_is_connected();

        if (wifi_ok && s_config.paired && (!initial_cfg_synced || hc_mqtt_consume_sync_request())) {
            if (hc_http_fetch_config(&s_config) == ESP_OK) {
                initial_cfg_synced = true;
            }
        }

        // 4. Hardware self-test command handler
        char hw_req_id[48] = {0};
        if (wifi_ok && s_config.paired && hc_access_mqtt_consume_hw_test_request(hw_req_id, sizeof(hw_req_id))) {
            execute_and_report_hardware_test(hw_req_id);
        }

        // 5. Non-blocking RC522 RFID polling & cloud-verified scan handling
        if (hc_access_is_rc522_ready()) {
            uint8_t raw_uid[10] = {0};
            size_t uid_len = 0;
            if (hc_rc522_poll_uid(raw_uid, sizeof(raw_uid), &uid_len)) {
                hc_access_scan_decision_t dec;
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
                    // Render "Verifying Card" before HTTPS round-trip so optional display updates immediately
                    hc_access_display_render_if_changed(dec.line1, dec.line2);
                    dispatch_scan_event_to_cloud(&dec);
                }
            }
        }

        // 6. State timeouts & optional I2C display refresh
        char disp_l1[HC_ACCESS_DISPLAY_LINE_MAX];
        char disp_l2[HC_ACCESS_DISPLAY_LINE_MAX];
        hc_access_lock();
        hc_buzzer_pattern_t tick_buzz = hc_access_tick(
            hc_access_runtime_ptr(),
            now_ms,
            s_config.paired,
            wifi_ok,
            mqtt_ok
        );
        hc_copy_str(disp_l1, sizeof(disp_l1), hc_access_runtime_ptr()->display_line1);
        hc_copy_str(disp_l2, sizeof(disp_l2), hc_access_runtime_ptr()->display_line2);
        hc_access_unlock();

        if (tick_buzz != HC_BUZZER_NONE) {
            hc_access_buzzer_play(tick_buzz);
        }
        hc_access_display_render_if_changed(disp_l1, disp_l2);

        // 7. Periodic device heartbeat + OTA rollback confirmation
        uint32_t hb_interval_ms = (uint32_t)hc_io_get_heartbeat_interval_sec() * 1000U;
        if (hb_interval_ms < 15000U) hb_interval_ms = 45000U;
        if (wifi_ok && s_config.paired &&
            (last_hb_ms == 0 || hc_ota_needs_heartbeat() || (uint32_t)(now_ms - last_hb_ms) >= hb_interval_ms)) {
            last_hb_ms = now_ms;
            if (hc_http_post_heartbeat(&s_config) == ESP_OK) {
                hc_ota_notify_heartbeat_ok();
            }
        }

        vTaskDelay(pdMS_TO_TICKS(80));
    }
}
