#include "access_mqtt.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "access_buzzer.h"
#include "access_config_bridge.h"
#include "cJSON.h"
#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mqtt_client.h"

static const char *TAG = "hc_access_mqtt";

static esp_mqtt_client_handle_t s_client = NULL;
static homecore_config_t *s_cfg = NULL;
static bool s_mqtt_connected = false;
static bool s_mqtt_link_down = false;
static bool s_sync_requested = false;
static bool s_bootstrap_request = false;
static bool s_hw_test_requested = false;
static char s_hw_test_req_id[48] = {0};
static char s_last_mqtt_error[128] = {0};

static uint32_t monotonic_ms(void) {
    return (uint32_t)(esp_timer_get_time() / 1000LL);
}

bool hc_mqtt_is_started(void) {
    return s_client != NULL;
}

bool hc_mqtt_is_connected(void) {
    return s_mqtt_connected;
}

const char *hc_mqtt_get_last_error(void) {
    return s_last_mqtt_error;
}

bool hc_mqtt_consume_sync_request(void) {
    bool val = s_sync_requested;
    s_sync_requested = false;
    return val;
}

bool hc_mqtt_consume_bootstrap_request(void) {
    bool val = s_bootstrap_request;
    s_bootstrap_request = false;
    return val;
}

bool hc_access_mqtt_consume_hw_test_request(char *out_req_id, size_t max_len) {
    if (!s_hw_test_requested) return false;
    s_hw_test_requested = false;
    if (out_req_id && max_len > 0) {
        hc_copy_str(out_req_id, max_len, s_hw_test_req_id);
    }
    s_hw_test_req_id[0] = '\0';
    return true;
}

/**
 * Coalesces reconnect requests from every caller.
 *
 * The Access supervisor asks for a reconnect on every supervision tick while
 * the broker is unreachable. `esp_mqtt_client_reconnect()` is not the internal
 * auto-reconnect timer: each call resets the client's wait window and starts a
 * fresh TLS handshake. Calling it twice a second during an outage meant a
 * handshake twice a second — continuous radio TX and mbedTLS work on the
 * reader, which shows up as unexplained heat and as a broker that logs a new
 * connection attempt every second. At most one nudge per 15 s, at most three
 * per outage; the client's own reconnect logic owns the link after that.
 */
#define HC_MQTT_NUDGE_MIN_INTERVAL_MS 15000U
#define HC_MQTT_MAX_NUDGES_PER_OUTAGE 3U

static uint32_t s_last_nudge_ms = 0;
static uint8_t s_nudges_this_outage = 0;

void hc_mqtt_trigger_reconnect(void) {
    if (!s_client || s_mqtt_connected) return;
    if (s_nudges_this_outage >= HC_MQTT_MAX_NUDGES_PER_OUTAGE) return;

    const uint32_t now_ms = monotonic_ms();
    if (s_last_nudge_ms != 0 &&
        (uint32_t)(now_ms - s_last_nudge_ms) < HC_MQTT_NUDGE_MIN_INTERVAL_MS) {
        return;
    }
    s_last_nudge_ms = now_ms;
    s_nudges_this_outage++;
    esp_mqtt_client_reconnect(s_client);
}

void hc_mqtt_stop(void) {
    s_mqtt_connected = false;
    s_last_nudge_ms = 0;
    s_nudges_this_outage = 0;
    if (s_client) {
        esp_mqtt_client_stop(s_client);
        esp_mqtt_client_destroy(s_client);
        s_client = NULL;
    }
}

void hc_mqtt_publish_status(const char *status_str) {
    if (!s_client || !s_mqtt_connected || !s_cfg) return;
    char topic[224];
    snprintf(topic, sizeof(topic), "%s/status/online", s_cfg->topic_prefix);
    cJSON *root = cJSON_CreateObject();
    if (!root) return;
    cJSON_AddStringToObject(root, "status", status_str ? status_str : "online");
    cJSON_AddStringToObject(root, "firmware_family", HOMECORE_FIRMWARE_FAMILY);
    cJSON_AddStringToObject(root, "firmware_version", hc_get_runtime_fw_version());
    cJSON_AddStringToObject(root, "board_slug", HOMECORE_BOARD_SLUG);
    char *payload = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!payload) return;
    esp_mqtt_client_publish(s_client, topic, payload, 0, 1, 0);
    cJSON_free(payload);
}

void hc_mqtt_publish_ota_progress(const char *history_id, const char *status, int progress_pct) {
    if (!s_client || !s_mqtt_connected || !s_cfg || !history_id) return;
    char topic[224];
    snprintf(topic, sizeof(topic), "%s/ota/progress", s_cfg->topic_prefix);
    cJSON *root = cJSON_CreateObject();
    if (!root) return;
    cJSON_AddStringToObject(root, "history_id", history_id);
    cJSON_AddStringToObject(root, "status", status ? status : "flashing");
    cJSON_AddNumberToObject(root, "progress_percent", progress_pct);
    cJSON_AddStringToObject(root, "firmware_version", hc_get_runtime_fw_version());
    char *payload = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!payload) return;
    esp_mqtt_client_publish(s_client, topic, payload, 0, 0, 0);
    cJSON_free(payload);
}

void hc_mqtt_publish_config_ack(uint32_t revision, const char *hash) {
    if (!s_client || !s_mqtt_connected || !s_cfg || revision == 0) return;
    char topic[224];
    snprintf(topic, sizeof(topic), "%s/config/ack", s_cfg->topic_prefix);
    cJSON *root = cJSON_CreateObject();
    if (!root) return;
    cJSON_AddNumberToObject(root, "revision", (double)revision);
    if (hash && strlen(hash) > 0) {
        cJSON_AddStringToObject(root, "hash", hash);
    }
    char *payload = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!payload) return;
    esp_mqtt_client_publish(s_client, topic, payload, 0, 1, 0);
    cJSON_free(payload);
}

static void handle_project_command(const char *data, int len) {
    if (!data || len <= 0) return;
    cJSON *root = cJSON_ParseWithLength(data, (size_t)len);
    if (!root) return;

    cJSON *act_j = cJSON_GetObjectItem(root, "action");
    const char *action = (cJSON_IsString(act_j) && act_j->valuestring) ? act_j->valuestring : "";

    if (strcmp(action, "enroll_card") == 0) {
        cJSON *sid_j = cJSON_GetObjectItem(root, "sessionId");
        cJSON *lbl_j = cJSON_GetObjectItem(root, "employeeLabel");
        cJSON *ttl_j = cJSON_GetObjectItem(root, "ttlMs");
        if (cJSON_IsString(sid_j) && sid_j->valuestring) {
            uint32_t ttl_ms = cJSON_IsNumber(ttl_j) ? (uint32_t)ttl_j->valuedouble : 60000U;
            hc_access_lock();
            hc_access_start_enrollment(
                hc_access_runtime_ptr(),
                sid_j->valuestring,
                cJSON_IsString(lbl_j) ? lbl_j->valuestring : "Tap Badge Now",
                monotonic_ms(),
                ttl_ms
            );
            hc_access_unlock();
            hc_access_buzzer_play(HC_BUZZER_SCAN_READ);
        }
    } else if (strcmp(action, "cancel_enroll") == 0) {
        hc_access_lock();
        hc_access_cancel_enrollment(hc_access_runtime_ptr());
        hc_access_unlock();
    } else if (strcmp(action, "scan_result") == 0) {
        cJSON *eid_j = cJSON_GetObjectItem(root, "eventId");
        cJSON *acc_j = cJSON_GetObjectItem(root, "accepted");
        cJSON *tone_j = cJSON_GetObjectItem(root, "tone");
        cJSON *l1_j = cJSON_GetObjectItem(root, "line1");
        cJSON *l2_j = cJSON_GetObjectItem(root, "line2");

        hc_buzzer_pattern_t buzz = HC_BUZZER_NONE;
        bool matched = false;
        hc_access_lock();
        matched = hc_access_on_backend_result(
            hc_access_runtime_ptr(),
            cJSON_IsString(eid_j) ? eid_j->valuestring : NULL,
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
    } else if (strcmp(action, "hardware_test") == 0) {
        cJSON *req_j = cJSON_GetObjectItem(root, "requestId");
        if (cJSON_IsString(req_j) && req_j->valuestring) {
            hc_copy_str(s_hw_test_req_id, sizeof(s_hw_test_req_id), req_j->valuestring);
        } else {
            s_hw_test_req_id[0] = '\0';
        }
        s_hw_test_requested = true;
    }

    cJSON_Delete(root);
}

static void handle_system_command(const char *data, int len) {
    if (!data || len <= 0 || !s_cfg) return;
    cJSON *root = cJSON_ParseWithLength(data, (size_t)len);
    if (!root) return;
    cJSON *act_j = cJSON_GetObjectItem(root, "action");
    const char *act = (cJSON_IsString(act_j) && act_j->valuestring) ? act_j->valuestring : "";

    if (strcmp(act, "restart") == 0) {
        cJSON_Delete(root);
        vTaskDelay(pdMS_TO_TICKS(300));
        esp_restart();
        return;
    } else if (strcmp(act, "sync_config") == 0) {
        s_sync_requested = true;
        s_bootstrap_request = true;
    } else if (strcmp(act, "reconnect") == 0) {
        esp_mqtt_client_disconnect(s_client);
    } else if (strcmp(act, "reset") == 0) {
        cJSON_Delete(root);
        hc_nvs_factory_reset();
        vTaskDelay(pdMS_TO_TICKS(300));
        esp_restart();
        return;
    } else if (strcmp(act, "update_wifi") == 0) {
        cJSON *ssid_j = cJSON_GetObjectItem(root, "wifi_ssid");
        cJSON *pass_j = cJSON_GetObjectItem(root, "wifi_password");
        if (cJSON_IsString(ssid_j) && strlen(ssid_j->valuestring) > 0) {
            hc_wifi_apply_new_credentials(
                s_cfg,
                ssid_j->valuestring,
                cJSON_IsString(pass_j) ? pass_j->valuestring : ""
            );
        }
    }
    cJSON_Delete(root);
}

static void handle_ota_command(const char *data, int len) {
    if (!data || len <= 0 || !s_cfg) return;
    cJSON *root = cJSON_ParseWithLength(data, (size_t)len);
    if (!root) return;
    cJSON *rel_j = cJSON_GetObjectItem(root, "release_id");
    cJSON *hist_j = cJSON_GetObjectItem(root, "history_id");
    cJSON *ver_j = cJSON_GetObjectItem(root, "target_version");
    /* The Worker's OTA payload historically carried the target version as
     * `version` (the smart-home firmware reads that key). Accept both so the
     * boot-time version check is never vacuous. */
    if (!cJSON_IsString(ver_j)) {
        ver_j = cJSON_GetObjectItem(root, "version");
    }
    if (cJSON_IsString(rel_j) && cJSON_IsString(hist_j)) {
        hc_ota_start_async(
            s_cfg,
            rel_j->valuestring,
            hist_j->valuestring,
            cJSON_IsString(ver_j) ? ver_j->valuestring : NULL
        );
    }
    cJSON_Delete(root);
}

static void handle_config_snapshot(const char *data, int len) {
    if (!data || len <= 0 || !s_cfg) return;
    char *copy = (char *)malloc((size_t)len + 1);
    if (!copy) return;
    memcpy(copy, data, (size_t)len);
    copy[len] = '\0';

    bool changed = false;
    if (hc_io_apply_config_json(copy, &changed) == ESP_OK) {
        s_cfg->config_revision = hc_io_get_config_revision();
        hc_copy_str(s_cfg->config_hash, sizeof(s_cfg->config_hash), hc_io_get_config_hash());
        s_cfg->heartbeat_interval_sec = hc_io_get_heartbeat_interval_sec();
        if (changed) {
            hc_nvs_save_config(s_cfg);
        }
        hc_mqtt_publish_config_ack(s_cfg->config_revision, s_cfg->config_hash);
        /* The Worker publishes a snapshot exactly when the project's
         * configuration changed — including an attendance-policy save. Ask the
         * main loop to re-fetch the offline bootstrap (policy + active users)
         * right now so the new rules reach flash within seconds, not at the
         * next 10-minute refresh. */
        s_bootstrap_request = true;
    }
    free(copy);
}

static void mqtt_event_handler(void *arg, esp_event_base_t base, int32_t event_id, void *event_data) {
    (void)arg;
    (void)base;
    esp_mqtt_event_handle_t event = (esp_mqtt_event_handle_t)event_data;

    switch ((esp_mqtt_event_id_t)event_id) {
        case MQTT_EVENT_CONNECTED: {
            s_mqtt_connected = true;
            s_mqtt_link_down = false;
            s_last_nudge_ms = 0;
            s_nudges_this_outage = 0;
            s_last_mqtt_error[0] = '\0';

            char sub_cmd[224];
            char sub_ota[224];
            char sub_cfg[224];
            snprintf(sub_cmd, sizeof(sub_cmd), "%s/cmd/#", s_cfg->topic_prefix);
            snprintf(sub_ota, sizeof(sub_ota), "%s/ota/cmd", s_cfg->topic_prefix);
            snprintf(sub_cfg, sizeof(sub_cfg), "%s/config/snapshot", s_cfg->topic_prefix);

            esp_mqtt_client_subscribe(s_client, sub_cmd, 1);
            esp_mqtt_client_subscribe(s_client, sub_ota, 1);
            esp_mqtt_client_subscribe(s_client, sub_cfg, 1);

            hc_mqtt_publish_status("online");
            ESP_LOGI(TAG, "HomecoreOS-Access connected to EMQX TLS broker");
            break;
        }

        case MQTT_EVENT_DISCONNECTED:
            s_mqtt_connected = false;
            if (!s_mqtt_link_down) {
                s_mqtt_link_down = true;
                ESP_LOGW(TAG, "EMQX TLS link disconnected; auto-reconnect active");
            }
            break;

        case MQTT_EVENT_ERROR:
            if (event && event->error_handle) {
                snprintf(
                    s_last_mqtt_error,
                    sizeof(s_last_mqtt_error),
                    "mqtt_err_type=%d rc=%d",
                    (int)event->error_handle->error_type,
                    (int)event->error_handle->connect_return_code
                );
            }
            break;

        case MQTT_EVENT_DATA: {
            if (!event || !event->topic || event->topic_len <= 0) break;
            char topic[224];
            size_t tlen = (size_t)event->topic_len < sizeof(topic) - 1
                ? (size_t)event->topic_len
                : sizeof(topic) - 1;
            memcpy(topic, event->topic, tlen);
            topic[tlen] = '\0';

            if (strstr(topic, "/cmd/project") != NULL) {
                handle_project_command(event->data, event->data_len);
            } else if (strstr(topic, "/cmd/system") != NULL) {
                handle_system_command(event->data, event->data_len);
            } else if (strstr(topic, "/ota/cmd") != NULL) {
                handle_ota_command(event->data, event->data_len);
            } else if (strstr(topic, "/config/snapshot") != NULL) {
                handle_config_snapshot(event->data, event->data_len);
            }
            break;
        }

        default:
            break;
    }
}

esp_err_t hc_mqtt_start(homecore_config_t *cfg) {
    if (!cfg || !cfg->paired || strlen(cfg->mqtt_host) == 0) {
        return ESP_ERR_INVALID_STATE;
    }
    hc_mqtt_stop();
    s_cfg = cfg;

    static char broker_uri[256];
    snprintf(
        broker_uri,
        sizeof(broker_uri),
        "%s://%s:%u",
        cfg->mqtt_tls ? "mqtts" : "mqtt",
        cfg->mqtt_host,
        cfg->mqtt_port
    );

    static char lwt_topic[224];
    snprintf(lwt_topic, sizeof(lwt_topic), "%s/status/online", cfg->topic_prefix);
    static const char *lwt_msg = "{\"status\":\"offline\"}";

    esp_mqtt_client_config_t mqtt_cfg = {
        .broker.address.uri = broker_uri,
        .broker.verification.crt_bundle_attach = cfg->mqtt_tls ? esp_crt_bundle_attach : NULL,
        .credentials.username = cfg->mqtt_username,
        .credentials.client_id = cfg->mqtt_client_id,
        .credentials.authentication.password = cfg->mqtt_password,
        .session.disable_clean_session = true,
        .session.last_will.topic = lwt_topic,
        .session.last_will.msg = lwt_msg,
        .session.last_will.msg_len = (int)strlen(lwt_msg),
        .session.last_will.qos = 1,
        .session.last_will.retain = 0,
        .network.disable_auto_reconnect = false,
        .network.reconnect_timeout_ms = 5000,
    };

    s_client = esp_mqtt_client_init(&mqtt_cfg);
    esp_mqtt_client_register_event(s_client, ESP_EVENT_ANY_ID, mqtt_event_handler, NULL);
    return esp_mqtt_client_start(s_client);
}
