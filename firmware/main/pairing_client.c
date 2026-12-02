#include "homecore_config.h"
#include "pairing_logic.h"
#include "role_runtime.h"
#include "runtime_health.h"
#include "sdkconfig.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "cJSON.h"
#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_netif.h"
#if HOMECORE_HAS_WIFI
#include "esp_wifi.h"
#endif

static const char *TAG = "hc_pairing";

typedef struct {
    char *buf;
    size_t len;
    size_t cap;
} http_resp_acc_t;

static esp_err_t http_event_cb(esp_http_client_event_t *evt) {
    http_resp_acc_t *acc = (http_resp_acc_t *)evt->user_data;
    if (!acc) return ESP_OK;

    if (evt->event_id == HTTP_EVENT_ON_DATA && evt->data_len > 0) {
        if (acc->len + evt->data_len + 1 > acc->cap) {
            size_t next_cap = (acc->cap == 0 ? 1024 : acc->cap * 2) + evt->data_len;
            if (next_cap > 16384) return ESP_ERR_NO_MEM;
            char *next = realloc(acc->buf, next_cap);
            if (!next) return ESP_ERR_NO_MEM;
            acc->buf = next;
            acc->cap = next_cap;
        }
        memcpy(acc->buf + acc->len, evt->data, evt->data_len);
        acc->len += evt->data_len;
        acc->buf[acc->len] = '\0';
    }
    return ESP_OK;
}

void hc_net_get_sta_ip(char *out, size_t max_len) {
    snprintf(out, max_len, "0.0.0.0");
    esp_netif_t *netif = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    if (!netif) return;
    esp_netif_ip_info_t ip_info;
    if (esp_netif_get_ip_info(netif, &ip_info) == ESP_OK) {
        snprintf(out, max_len, IPSTR, IP2STR(&ip_info.ip));
    }
}

static void get_sta_ip_str(char *out, size_t max_len) {
    hc_net_get_sta_ip(out, max_len);
}

/* ------------------------------------------------------------------------- */
/* Pairing diagnostics                                                       */
/* ------------------------------------------------------------------------- */

/**
 * The last pairing outcome, in the form every transport reports it.
 *
 * Deliberately a single struct with a single writer (`diag_set`), so the BLE
 * status notification, the local page, the recovery console and the heartbeat
 * can never disagree about which stage failed.
 */
static hc_pairing_diagnostics_t s_diag;
static volatile bool s_retry_requested = false;

static void diag_reset(const char *stage) {
    s_diag.failing = false;
    s_diag.code_cleared = false;
    s_diag.http_status = 0;
    s_diag.reason[0] = '\0';
    s_diag.message[0] = '\0';
    s_diag.extra[0] = '\0';
    s_diag.firmware_message[0] = '\0';
    hc_copy_str(s_diag.stage, sizeof(s_diag.stage), stage ? stage : "idle");
}

static void diag_set(
    const char *stage,
    int http_status,
    const char *reason,
    const char *message,
    const char *firmware_message
) {
    s_diag.failing = true;
    s_diag.http_status = http_status;
    hc_copy_str(s_diag.stage, sizeof(s_diag.stage), stage ? stage : "pairing_failed");
    hc_copy_str(s_diag.reason, sizeof(s_diag.reason), reason ? reason : "");
    hc_copy_str(s_diag.message, sizeof(s_diag.message), message ? message : "");
    hc_copy_str(
        s_diag.firmware_message,
        sizeof(s_diag.firmware_message),
        firmware_message ? firmware_message : ""
    );
    const char *mqtt_err = hc_mqtt_get_last_error();
    hc_copy_str(s_diag.mqtt_error, sizeof(s_diag.mqtt_error), mqtt_err ? mqtt_err : "");
}

const hc_pairing_diagnostics_t *hc_pairing_get_diagnostics(void) {
    return &s_diag;
}

void hc_pairing_request_retry(void) {
    s_retry_requested = true;
}

bool hc_pairing_take_retry_request(void) {
    const bool requested = s_retry_requested;
    s_retry_requested = false;
    return requested;
}

void hc_pairing_note_mqtt_failure(const char *stage, const char *mqtt_error) {
    s_diag.failing = true;
    s_diag.code_cleared = false;
    hc_copy_str(s_diag.stage, sizeof(s_diag.stage), stage ? stage : "mqtt_auth_failed");
    hc_copy_str(s_diag.mqtt_error, sizeof(s_diag.mqtt_error), mqtt_error ? mqtt_error : "");
    if (s_diag.firmware_message[0] == '\0') {
        hc_copy_str(
            s_diag.firmware_message,
            sizeof(s_diag.firmware_message),
            "The broker did not accept the provisioned credentials"
        );
    }
}

void hc_pairing_note_verified(void) {
    s_diag.attempt_count = 0;
    diag_reset("verified");
    s_diag.mqtt_error[0] = '\0';
}

/**
 * Whether this session carries proof that a human is physically at the board.
 *
 * The Worker decides from the *code* whether proof is mandatory, and the board
 * cannot know that before it asks. What the board does know is whether the
 * credentials reached it through a channel that itself required physical
 * possession: a BOOT-button recovery session, the encrypted BLE setup channel
 * (which needs the board's Setup PIN), the local setup AP (which needs the
 * board's WPA2 passphrase shown on the same physical board) or the local
 * recovery console over USB/BLE. That is a real proof-of-possession, so it is
 * sent proactively instead of failing a recovery code with a bare 403.
 */
static bool session_has_physical_proof(const homecore_config_t *cfg) {
    if (!cfg) return false;
    if (cfg->physical_confirmed) return true;
    if (strcmp(cfg->prov_transport, "ble") == 0) return true;
    if (strcmp(cfg->prov_transport, "softap") == 0) return true;
    if (strcmp(cfg->prov_transport, "recovery_console") == 0) return true;
    if (strcmp(cfg->prov_transport, "usb_console") == 0) return true;
    return false;
}

static const char *session_confirmation_method(const homecore_config_t *cfg) {
    if (!cfg) return "local_portal";
    if (cfg->physical_confirmed && cfg->confirm_method[0] != '\0') {
        return hc_pairing_normalize_recovery_method(cfg->confirm_method);
    }
    if (strcmp(cfg->prov_transport, "ble") == 0) return "ble_recovery";
    if (strcmp(cfg->prov_transport, "softap") == 0) return "local_portal";
    if (strcmp(cfg->prov_transport, "recovery_console") == 0) return "recovery_console";
    if (strcmp(cfg->prov_transport, "usb_console") == 0) return "recovery_console";
    return hc_pairing_normalize_recovery_method(cfg->confirm_method);
}

/* ------------------------------------------------------------------------- */
/* HTTP plumbing                                                             */
/* ------------------------------------------------------------------------- */

/**
 * Whether the last HTTP call to the Worker failed.
 *
 * A board whose router or uplink is down retries on every heartbeat. The first
 * failure is a real WARN an operator needs; the two-hundredth, an hour later,
 * is noise that costs a UART line a minute and buries everything else. So an
 * outage is logged once when it starts and once when it ends, and the
 * per-attempt detail is DEBUG.
 */
static bool s_http_failing = false;

/**
 * Performs one HTTPS request.
 *
 * `out_err_body` is filled for a non-2xx answer as well, because the Worker's
 * `reason`/`error` is the only thing that can tell the user *why* a call was
 * refused (pairing diagnostics, or the offline-batch logger). It is sanitized
 * by the Worker and response-side only — never logged together with
 * credentials, and never echoed anywhere but the serial diagnostics.
 */
static esp_err_t perform_http_json_ex(
    const homecore_config_t *cfg,
    esp_http_client_method_t method,
    const char *path,
    const char *json_body,
    bool with_bearer,
    char **out_resp_buf,
    int *out_status,
    char **out_err_body
) {
    if (out_status) *out_status = 0;
    if (out_err_body) *out_err_body = NULL;

    if (!cfg || strlen(cfg->backend_url) == 0 || !hc_wifi_is_connected()) {
        return ESP_ERR_INVALID_STATE;
    }
    if (with_bearer && strlen(cfg->device_api_token) == 0) {
        return ESP_ERR_INVALID_STATE;
    }

    char url[320];
    int n = snprintf(url, sizeof(url), "%s%s", cfg->backend_url, path);
    if (n < 0 || (size_t)n >= sizeof(url)) {
        return ESP_ERR_INVALID_SIZE;
    }

    http_resp_acc_t acc = {0};
    esp_http_client_config_t http_cfg = {
        .url = url,
        .method = method,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .event_handler = http_event_cb,
        .user_data = &acc,
        .timeout_ms = 12000,
    };

    esp_http_client_handle_t client = esp_http_client_init(&http_cfg);
    if (!client) return ESP_ERR_NO_MEM;

    if (json_body) {
        esp_http_client_set_header(client, "Content-Type", "application/json");
        esp_http_client_set_post_field(client, json_body, strlen(json_body));
    }

    if (with_bearer) {
        char auth[192];
        snprintf(auth, sizeof(auth), "Bearer %s", cfg->device_api_token);
        esp_http_client_set_header(client, "Authorization", auth);
    }

    esp_err_t err = esp_http_client_perform(client);
    int status = esp_http_client_get_status_code(client);
    esp_http_client_cleanup(client);

    if (out_status) *out_status = status;

    if (err != ESP_OK || status < 200 || status >= 300) {
        /* One line per outage, not one per attempt. A board whose router is
         * down retries this path on every heartbeat; printing a WARN each time
         * costs a UART line a minute for hours and hides the transition that
         * matters (the first failure and the recovery). */
        if (!s_http_failing) {
            s_http_failing = true;
            ESP_LOGW(TAG, "HTTP %s failed (err=%s, status=%d); further failures stay silent until it recovers",
                     path, esp_err_to_name(err), status);
        } else {
            ESP_LOGD(TAG, "HTTP %s failed (err=%s, status=%d)", path, esp_err_to_name(err), status);
        }
        if (out_err_body) {
            *out_err_body = acc.buf;
        } else {
            free(acc.buf);
        }
        return ESP_FAIL;
    }
    if (s_http_failing) {
        /* The link came back: say so once, so an outage has a clear end in the
         * serial record instead of trailing off into silence. */
        s_http_failing = false;
        ESP_LOGI(TAG, "HTTP %s recovered (status=%d)", path, status);
    }

    if (out_resp_buf) {
        *out_resp_buf = acc.buf;
    } else {
        free(acc.buf);
    }
    return ESP_OK;
}

static esp_err_t perform_http_json(
    const homecore_config_t *cfg,
    esp_http_client_method_t method,
    const char *path,
    const char *json_body,
    bool with_bearer,
    char **out_resp_buf
) {
    return perform_http_json_ex(cfg, method, path, json_body, with_bearer,
                                out_resp_buf, NULL, NULL);
}

/* ------------------------------------------------------------------------- */
/* Claim / recovery                                                          */
/* ------------------------------------------------------------------------- */

/** Reads the Worker's `{"error":…,"reason":…}` body without touching secrets. */
static void extract_worker_error(
    const char *body,
    char *out_reason,
    size_t reason_cap,
    char *out_message,
    size_t message_cap
) {
    if (out_reason && reason_cap > 0) out_reason[0] = '\0';
    if (out_message && message_cap > 0) out_message[0] = '\0';
    if (!body) return;
    hc_json_get_top_level(body, "reason", out_reason, reason_cap, NULL);
    if (message_cap > 0) {
        bool truncated = false;
        if (!hc_json_get_top_level(body, "error", out_message, message_cap, &truncated) ||
            truncated) {
            /* A long sentence is not a reason to lose the message entirely. */
            if (out_message) out_message[message_cap - 1] = '\0';
        }
        if (out_message && out_message[0] == '\0') {
            hc_json_get_top_level(body, "message", out_message, message_cap, NULL);
        }
    }
}

/** Copy size guards: the parser's capacities are the config's capacities. */
_Static_assert(HC_PAIR_BOARD_ID_CAP == sizeof(((homecore_config_t *)0)->board_instance_id),
               "pairing board id capacity must match config");
_Static_assert(HC_PAIR_ACCOUNT_ID_CAP == sizeof(((homecore_config_t *)0)->account_id),
               "pairing account id capacity must match config");
_Static_assert(HC_PAIR_BROKER_HOST_CAP == sizeof(((homecore_config_t *)0)->mqtt_host),
               "pairing broker host capacity must match config");
_Static_assert(HC_PAIR_MQTT_USER_CAP == sizeof(((homecore_config_t *)0)->mqtt_username),
               "pairing mqtt username capacity must match config");
_Static_assert(HC_PAIR_MQTT_PASS_CAP == sizeof(((homecore_config_t *)0)->mqtt_password),
               "pairing mqtt password capacity must match config");
_Static_assert(HC_PAIR_MQTT_CLIENT_CAP == sizeof(((homecore_config_t *)0)->mqtt_client_id),
               "pairing mqtt client id capacity must match config");
_Static_assert(HC_PAIR_TOPIC_PREFIX_CAP == sizeof(((homecore_config_t *)0)->topic_prefix),
               "pairing topic prefix capacity must match config");
_Static_assert(HC_PAIR_DEVICE_TOKEN_CAP == sizeof(((homecore_config_t *)0)->device_api_token),
               "pairing device token capacity must match config");

static void apply_credentials(homecore_config_t *cfg, const hc_pairing_credentials_t *creds) {
    hc_copy_str(cfg->board_instance_id, sizeof(cfg->board_instance_id), creds->board_instance_id);
    hc_copy_str(cfg->account_id, sizeof(cfg->account_id), creds->account_id);
    hc_copy_str(cfg->mqtt_host, sizeof(cfg->mqtt_host), creds->broker_host);
    cfg->mqtt_port = creds->tls_port;
    cfg->mqtt_tls = true;
    hc_copy_str(cfg->mqtt_username, sizeof(cfg->mqtt_username), creds->mqtt_username);
    hc_copy_str(cfg->mqtt_password, sizeof(cfg->mqtt_password), creds->mqtt_password);
    hc_copy_str(cfg->mqtt_client_id, sizeof(cfg->mqtt_client_id), creds->mqtt_client_id);
    hc_copy_str(cfg->topic_prefix, sizeof(cfg->topic_prefix), creds->topic_prefix);
    hc_copy_str(cfg->device_api_token, sizeof(cfg->device_api_token), creds->device_api_token);
}

esp_err_t hc_pairing_claim_if_needed(homecore_config_t *cfg) {
    if (!cfg) return ESP_ERR_INVALID_ARG;
    if (cfg->paired) {
        return ESP_OK;
    }
    if (strlen(cfg->pending_pair_code) != 6 || strlen(cfg->backend_url) == 0) {
        diag_set(
            "pairing_code_missing",
            0,
            "no_pairing_code",
            "No pairing code is stored on the board. Generate one in HomecoreOS and enter it here.",
            "pending_pair_code/backend_url empty in NVS"
        );
        return ESP_ERR_INVALID_STATE;
    }
    if (!hc_wifi_is_connected()) {
        diag_set(
            "wifi_offline",
            0,
            "wifi_offline",
            "The board is not on Wi-Fi yet, so it cannot reach HomecoreOS.",
            "STA link is down; claim postponed"
        );
        return ESP_ERR_INVALID_STATE;
    }

    hc_nvs_ensure_identity_key(cfg);

    const bool have_proof = session_has_physical_proof(cfg);
    /* The recovery endpoint is only used when the board is genuinely in a
     * recovery session. Every other flow posts to /pair and carries the proof
     * with it: the Worker decides from the *code* whether proof is mandatory,
     * and it accepts the same fields on both endpoints. */
    const bool use_recovery_endpoint = cfg->recovery_mode && have_proof;

    char uid[24];
    hc_wifi_get_mac_uid(uid, sizeof(uid));

    char ip_str[20];
    get_sta_ip_str(ip_str, sizeof(ip_str));

    cJSON *req_json = cJSON_CreateObject();
    if (!req_json) return ESP_ERR_NO_MEM;

    cJSON_AddStringToObject(req_json, "pairingCode", cfg->pending_pair_code);
    cJSON_AddStringToObject(req_json, "macAddress", uid);
    cJSON_AddStringToObject(req_json, "identityKey", cfg->identity_key);
    if (have_proof) {
        cJSON_AddBoolToObject(req_json, "physicalConfirmed", true);
        cJSON_AddStringToObject(
            req_json,
            "physicalConfirmationMethod",
            session_confirmation_method(cfg)
        );
    }
    cJSON_AddStringToObject(req_json, "firmwareVersion", hc_get_runtime_fw_version());
    cJSON_AddStringToObject(req_json, "firmwareFamily", HOMECORE_FIRMWARE_FAMILY);
    cJSON_AddStringToObject(req_json, "chipVariant", CONFIG_IDF_TARGET);
    cJSON_AddStringToObject(req_json, "boardSlug", HOMECORE_BOARD_SLUG);
    cJSON_AddStringToObject(req_json, "partitionScheme", HOMECORE_PARTITION_SCHEME);
    cJSON_AddNumberToObject(req_json, "flashSizeMb", HOMECORE_FLASH_SIZE_MB);
    cJSON_AddNumberToObject(req_json, "psramSizeMb", HOMECORE_PSRAM_SIZE_MB);
    cJSON_AddStringToObject(req_json, "wifiSsid", cfg->wifi_ssid);
    cJSON_AddStringToObject(req_json, "localIp", ip_str);
    if (strlen(cfg->setup_pin) >= 6) {
        cJSON_AddStringToObject(req_json, "bleSetupPin", cfg->setup_pin);
    }
    if (strlen(cfg->prov_transport) > 0) {
        cJSON_AddStringToObject(req_json, "provisioningTransport", cfg->prov_transport);
    }

    char *body = cJSON_PrintUnformatted(req_json);
    cJSON_Delete(req_json);
    if (!body) return ESP_ERR_NO_MEM;

    char *resp_buf = NULL;
    char *err_body = NULL;
    int status = 0;
    const char *endpoint = use_recovery_endpoint ? "/api/device/recover-pair" : "/api/device/pair";
    esp_err_t err = perform_http_json_ex(
        cfg, HTTP_METHOD_POST, endpoint, body, false, &resp_buf, &status, &err_body
    );
    cJSON_free(body);

    char reason[40] = {0};
    char message[128] = {0};
    extract_worker_error(err != ESP_OK ? err_body : NULL, reason, sizeof(reason), message, sizeof(message));
    if (err_body) free(err_body);

    if (err != ESP_OK) {
        free(resp_buf);
        s_diag.attempt_count++;
        const char *stage = hc_pairing_failure_stage(status, reason[0] ? reason : NULL);
        const hc_pairing_failure_class_t cls =
            hc_pairing_classify_failure(status, reason[0] ? reason : NULL);
        char local[128];
        if (status == 0) {
            snprintf(local, sizeof(local),
                     "The HTTPS request to %s did not complete (network, DNS or TLS)",
                     endpoint);
        } else {
            snprintf(local, sizeof(local),
                     "HomecoreOS answered %d on %s", status, endpoint);
        }
        if (message[0] == '\0') {
            hc_copy_str(message, sizeof(message),
                        "HomecoreOS could not accept the pairing request.");
        }
        diag_set(stage, status, reason, message, local);

        if (cls == HC_PAIR_FAIL_FATAL) {
            /* Retrying a dead code can only burn the rate limit and hide the
             * real problem. Clear it and say so; the user generates a new one. */
            cfg->pending_pair_code[0] = '\0';
            cfg->recovery_mode = false;
            cfg->physical_confirmed = false;
            cfg->confirm_method[0] = '\0';
            hc_nvs_save_config(cfg);
            s_diag.code_cleared = true;
            ESP_LOGE(TAG, "Pairing rejected permanently (stage=%s, status=%d, reason=%s); code cleared",
                     stage, status, reason[0] ? reason : "unknown");
        } else {
            ESP_LOGW(TAG, "Pairing attempt failed (stage=%s, status=%d, reason=%s); retrying",
                     stage, status, reason[0] ? reason : "unknown");
        }
        return ESP_FAIL;
    }

    if (!resp_buf) {
        s_diag.attempt_count++;
        diag_set("response_empty", status, "empty_response",
                 "HomecoreOS accepted the request but returned no pairing data.",
                 "HTTP 2xx with an empty body");
        return ESP_FAIL;
    }

    hc_pairing_credentials_t creds;
    char missing[40] = {0};
    const hc_pairing_parse_result_t parsed =
        hc_pairing_parse_response(resp_buf, &creds, missing, sizeof(missing));
    if (parsed != HC_PAIR_PARSE_OK || !hc_pairing_credentials_complete(&creds)) {
        free(resp_buf);
        s_diag.attempt_count++;
        char local[128];
        snprintf(local, sizeof(local),
                 "Case-sensitive response field \"%s\" was missing or did not fit (%s)",
                 missing[0] ? missing : "unknown",
                 hc_pairing_parse_result_name(parsed));
        /* The response is not trustworthy, so nothing is committed: no partial
         * identity in NVS, and the code stays so the board can retry. */
        diag_set("pairing_response_invalid", status, "response_invalid",
                 "HomecoreOS replied with an incomplete pairing response. Retrying.",
                 local);
        ESP_LOGE(TAG, "Pairing response rejected: %s", local);
        return ESP_FAIL;
    }

    apply_credentials(cfg, &creds);

    cJSON *root = cJSON_Parse(resp_buf);
    free(resp_buf);
    if (root) {
        cJSON *cfg_obj = cJSON_GetObjectItem(root, "config");
        if (cJSON_IsObject(cfg_obj)) {
            char *cfg_str = cJSON_PrintUnformatted(cfg_obj);
            if (cfg_str) {
                bool changed = false;
                hc_io_apply_config_json(cfg_str, &changed);
                /* Apply unified Controller/Node role from the pairing snapshot too so a
                 * re-paired Node immediately restores its persisted role. */
                hc_role_apply_snapshot(cfg, cfg_str);
                cJSON_free(cfg_str);
                cfg->config_revision = hc_io_get_config_revision();
                hc_copy_str(cfg->config_hash, sizeof(cfg->config_hash), hc_io_get_config_hash());
                cfg->heartbeat_interval_sec = hc_io_get_heartbeat_interval_sec();
            }
        }
        cJSON_Delete(root);
    }

    cfg->paired = true;
    cfg->pending_pair_code[0] = '\0';
    cfg->recovery_mode = false;
    cfg->physical_confirmed = false;
    cfg->confirm_method[0] = '\0';
    hc_nvs_save_config(cfg);
    diag_reset("claimed");
    ESP_LOGI(TAG, "Controller paired & synced successfully! ID=%s (broker %s:%u)",
             cfg->board_instance_id, cfg->mqtt_host, (unsigned)cfg->mqtt_port);
    return ESP_OK;
}

esp_err_t hc_http_fetch_config(homecore_config_t *cfg) {
    if (!cfg || !cfg->paired) return ESP_ERR_INVALID_STATE;
    char path[96];
    if (cfg->config_revision > 0) {
        snprintf(path, sizeof(path), "/api/device/config?knownRevision=%lu", (unsigned long)cfg->config_revision);
    } else {
        snprintf(path, sizeof(path), "/api/device/config");
    }
    char *resp_buf = NULL;
    esp_err_t err = perform_http_json(cfg, HTTP_METHOD_GET, path, NULL, true, &resp_buf);
    if (err != ESP_OK || !resp_buf) {
        free(resp_buf);
        return err;
    }
    bool changed = false;
    esp_err_t apply_err = hc_io_apply_config_json(resp_buf, &changed);
    // The role block is applied separately: it can change the transport this
    // device must keep alive (Controller vs Node), so it is never just IO config.
    bool role_changed = hc_role_apply_snapshot(cfg, resp_buf);
    free(resp_buf);
    if (role_changed) {
        changed = true;
    }
    if (apply_err == ESP_OK && changed) {
        cfg->config_revision = hc_io_get_config_revision();
        hc_copy_str(cfg->config_hash, sizeof(cfg->config_hash), hc_io_get_config_hash());
        cfg->heartbeat_interval_sec = hc_io_get_heartbeat_interval_sec();
        hc_nvs_save_config(cfg);
    }
    return apply_err;
}

esp_err_t hc_http_post_heartbeat(homecore_config_t *cfg) {
    if (!cfg || !cfg->paired) return ESP_ERR_INVALID_STATE;
    char ip_str[20];
    get_sta_ip_str(ip_str, sizeof(ip_str));

    int rssi = -60;
#if HOMECORE_HAS_WIFI
    wifi_ap_record_t ap_info;
    if (esp_wifi_sta_get_ap_info(&ap_info) == ESP_OK) {
        rssi = ap_info.rssi;
    }
#endif

    const char *mqtt_err = hc_mqtt_get_last_error();
    const char *wifi_err = hc_wifi_get_last_error();
    const char *reported_err = (mqtt_err && strlen(mqtt_err) > 0)
        ? mqtt_err
        : (wifi_err && strlen(wifi_err) > 0 ? wifi_err : NULL);

    // Compact JSON keys minimize payload bandwidth while staying accepted by Worker
    cJSON *root = cJSON_CreateObject();
    if (!root) return ESP_ERR_NO_MEM;
    cJSON_AddNumberToObject(root, "r", rssi);
    cJSON_AddStringToObject(root, "s", cfg->wifi_ssid);
    cJSON_AddStringToObject(root, "ip", ip_str);
    cJSON_AddStringToObject(root, "v", hc_get_runtime_fw_version());
    cJSON_AddStringToObject(root, "ff", HOMECORE_FIRMWARE_FAMILY);
    cJSON_AddStringToObject(root, "b", HOMECORE_BOARD_SLUG);
    cJSON_AddStringToObject(root, "ps", HOMECORE_PARTITION_SCHEME);
    cJSON_AddBoolToObject(root, "w", hc_wifi_is_connected());
    cJSON_AddBoolToObject(root, "m", hc_mqtt_is_connected());
    cJSON_AddBoolToObject(root, "bp", hc_ble_prov_is_active());
    if (hc_ota_is_bootloader_pending_verify()) {
        cJSON_AddBoolToObject(root, "op", true);
    }
    cJSON_AddNumberToObject(root, "rev", (double)cfg->config_revision);
    // Unified role fields: role + communication mode + ESP-NOW link state, plus
    // the Controller's Node roster (linked Nodes run no cloud session of their own).
    hc_role_fill_heartbeat(cfg, root);
    if (reported_err) {
        cJSON_AddStringToObject(root, "err", reported_err);
    }

    /**
     * Pairing diagnostics.
     *
     * `pstage`/`pfail` are sent on *every* heartbeat so the Worker can clear a
     * stored failure when the board recovers: a board that only ever reported
     * failures would leave "pairing failed at mqtt_auth_failed" in the console
     * forever after it started working.
     *
     * The detail fields are sent only while failing, and only sanitized facts:
     * the stage token, the Worker's HTTP status and reason, the Worker's own
     * sentence, the board's own sentence, and the MQTT client error. No pairing
     * code, MQTT password, device API token, Wi-Fi password or SSID is ever part
     * of this block — `pstage`/`preason` are fixed token sets, and the two
     * messages are sentences the Worker or this image composed.
     */
    const hc_pairing_diagnostics_t *diag = hc_pairing_get_diagnostics();
    if (diag) {
        cJSON_AddStringToObject(root, "pstage", diag->stage[0] ? diag->stage : "idle");
        cJSON_AddBoolToObject(root, "pfail", diag->failing);
        if (diag->failing) {
            if (diag->reason[0]) cJSON_AddStringToObject(root, "preason", diag->reason);
            cJSON_AddNumberToObject(root, "phttp", diag->http_status);
            if (diag->message[0]) {
                cJSON_AddStringToObject(root, "pmsg", diag->message);
            }
            if (diag->firmware_message[0]) {
                cJSON_AddStringToObject(root, "pfw", diag->firmware_message);
            }
            if (diag->mqtt_error[0]) {
                cJSON_AddStringToObject(root, "pmqtt", diag->mqtt_error);
            }
            cJSON_AddBoolToObject(root, "pclear", diag->code_cleared);
            cJSON_AddNumberToObject(root, "patt", (double)diag->attempt_count);
        }
    }

    /* Lightweight health telemetry: heap, minimum heap, uptime and the reset
     * reason. These are what tell an operator whether "hot board" is a leak, a
     * reset loop or a real power problem, without any polling of the board. */
    hc_runtime_health_t health;
    hc_collect_runtime_health(&health);
    if (health.free_heap_bytes > 0) {
        cJSON_AddNumberToObject(root, "heap", (double)health.free_heap_bytes);
        cJSON_AddNumberToObject(root, "hmin", (double)health.min_free_heap_bytes);
    }
    if (health.uptime_sec > 0) {
        cJSON_AddNumberToObject(root, "up", (double)health.uptime_sec);
    }
    cJSON_AddNumberToObject(root, "rst", (double)health.reset_reason);
    if (health.supervision_stack_high_water > 0) {
        cJSON_AddNumberToObject(root, "stk", (double)health.supervision_stack_high_water);
    }
    if (health.peripheral_error) {
        cJSON_AddStringToObject(root, "perr", health.peripheral_error);
    }

    char *payload = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!payload) return ESP_ERR_NO_MEM;

    char *resp_buf = NULL;
    esp_err_t res = perform_http_json(cfg, HTTP_METHOD_POST, "/api/device/heartbeat", payload, true, &resp_buf);
    cJSON_free(payload);

    if (res == ESP_OK && resp_buf) {
        cJSON *resp_j = cJSON_Parse(resp_buf);
        if (resp_j) {
            cJSON *srv_rev_j = cJSON_GetObjectItem(resp_j, "config_revision");
            cJSON *pub_j = cJSON_GetObjectItem(resp_j, "sync_published");
            uint32_t srv_rev = cJSON_IsNumber(srv_rev_j) ? (uint32_t)srv_rev_j->valuedouble : 0;
            bool sync_pub = cJSON_IsBool(pub_j) && cJSON_IsTrue(pub_j);
            cJSON_Delete(resp_j);

            // Pull a newer revision over HTTPS whenever the server could not
            // confirm an MQTT push, and always when this device holds no MQTT
            // session of its own (a Node linked over ESP-NOW). An EMQX publish to
            // a Node topic that has no subscriber is still accepted by the
            // broker, so `sync_published` alone is not proof of delivery.
            if (srv_rev > cfg->config_revision &&
                (!sync_pub || !hc_mqtt_is_connected())) {
                hc_http_fetch_config(cfg);
            }
        }
    }
    free(resp_buf);
    return res;
}

esp_err_t hc_http_post_telemetry(const homecore_config_t *cfg, const char *json_payload) {
    if (!cfg || !cfg->paired || !json_payload) return ESP_ERR_INVALID_STATE;
    return perform_http_json(cfg, HTTP_METHOD_POST, "/api/device/telemetry", json_payload, true, NULL);
}

esp_err_t hc_http_post_authenticated_json(
    const homecore_config_t *cfg,
    const char *path,
    const char *json_payload,
    char **out_resp_buf
) {
    return hc_http_post_authenticated_json_ex(cfg, path, json_payload, out_resp_buf,
                                              NULL, NULL);
}

esp_err_t hc_http_post_authenticated_json_ex(
    const homecore_config_t *cfg,
    const char *path,
    const char *json_payload,
    char **out_resp_buf,
    int *out_status,
    char **out_err_body
) {
    if (!cfg || !cfg->paired || !path || !json_payload) return ESP_ERR_INVALID_STATE;
    return perform_http_json_ex(cfg, HTTP_METHOD_POST, path, json_payload, true,
                                out_resp_buf, out_status, out_err_body);
}

esp_err_t hc_http_get_authenticated(
    const homecore_config_t *cfg,
    const char *path,
    char **out_resp_buf
) {
    if (!cfg || !cfg->paired || !path) return ESP_ERR_INVALID_STATE;
    return perform_http_json(cfg, HTTP_METHOD_GET, path, NULL, true, out_resp_buf);
}
