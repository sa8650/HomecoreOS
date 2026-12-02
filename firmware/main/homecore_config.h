#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "esp_err.h"
#include "io_state_logic.h"
#include "provisioning_logic.h"
#include "sdkconfig.h"

static inline void hc_copy_str(char *dst, size_t dst_cap, const char *src) {
    if (!dst || dst_cap == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t len = strlen(src);
    if (len >= dst_cap) len = dst_cap - 1;
    memcpy(dst, src, len);
    dst[len] = '\0';
}

/**
 * Formats a 6-byte MAC as "AA:BB:CC:DD:EE:FF".
 *
 * One copy for the whole firmware: the board UID, the ESP-NOW peer id, the AP
 * name suffix and the Log's device ids must all render the same MAC the same
 * way, or the Worker sees two identities for one radio.
 */
static inline void hc_format_mac(const uint8_t mac[6], char *out, size_t out_len) {
    if (!out || out_len == 0) return;
    if (!mac) {
        out[0] = '\0';
        return;
    }
    snprintf(out, out_len, "%02X:%02X:%02X:%02X:%02X:%02X",
             mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

#ifdef CONFIG_HOMECORE_FW_VERSION
#define HOMECORE_FW_VERSION CONFIG_HOMECORE_FW_VERSION
#else
#define HOMECORE_FW_VERSION "1.2.0"
#endif

#ifndef HOMECORE_FIRMWARE_FAMILY
#ifdef CONFIG_HOMECORE_FIRMWARE_FAMILY
#define HOMECORE_FIRMWARE_FAMILY CONFIG_HOMECORE_FIRMWARE_FAMILY
#else
#define HOMECORE_FIRMWARE_FAMILY "homecoreos"
#endif
#endif

#ifdef CONFIG_HOMECORE_BOARD_SLUG
#define HOMECORE_BOARD_SLUG CONFIG_HOMECORE_BOARD_SLUG
#else
#define HOMECORE_BOARD_SLUG "esp32-s3-devkitc-1-n16r8"
#endif

#ifdef CONFIG_HOMECORE_PARTITION_SCHEME
#define HOMECORE_PARTITION_SCHEME CONFIG_HOMECORE_PARTITION_SCHEME
#else
#define HOMECORE_PARTITION_SCHEME "dual_ota_16mb"
#endif

#ifdef CONFIG_HOMECORE_BOOT_BUTTON_GPIO
#define HOMECORE_BOOT_BUTTON_GPIO CONFIG_HOMECORE_BOOT_BUTTON_GPIO
#elif defined(CONFIG_IDF_TARGET_ESP32C5)
#define HOMECORE_BOOT_BUTTON_GPIO 28
#elif defined(CONFIG_IDF_TARGET_ESP32C2) || defined(CONFIG_IDF_TARGET_ESP32C3) || defined(CONFIG_IDF_TARGET_ESP32C6) || defined(CONFIG_IDF_TARGET_ESP32C61) || defined(CONFIG_IDF_TARGET_ESP32H2)
#define HOMECORE_BOOT_BUTTON_GPIO 9
#else
#define HOMECORE_BOOT_BUTTON_GPIO 0
#endif

#ifdef CONFIG_HOMECORE_FLASH_SIZE_MB
#define HOMECORE_FLASH_SIZE_MB CONFIG_HOMECORE_FLASH_SIZE_MB
#else
#define HOMECORE_FLASH_SIZE_MB 16
#endif

#ifdef CONFIG_HOMECORE_PSRAM_SIZE_MB
#define HOMECORE_PSRAM_SIZE_MB CONFIG_HOMECORE_PSRAM_SIZE_MB
#else
#define HOMECORE_PSRAM_SIZE_MB 0
#endif

#ifdef CONFIG_HOMECORE_I2C_DEFAULT_SDA_GPIO
#define HOMECORE_I2C_DEFAULT_SDA_GPIO CONFIG_HOMECORE_I2C_DEFAULT_SDA_GPIO
#elif defined(CONFIG_IDF_TARGET_ESP32S3) || defined(CONFIG_IDF_TARGET_ESP32S2)
#define HOMECORE_I2C_DEFAULT_SDA_GPIO 1
#elif defined(CONFIG_IDF_TARGET_ESP32C2) || defined(CONFIG_IDF_TARGET_ESP32C3) || defined(CONFIG_IDF_TARGET_ESP32C5) || defined(CONFIG_IDF_TARGET_ESP32C6) || defined(CONFIG_IDF_TARGET_ESP32C61) || defined(CONFIG_IDF_TARGET_ESP32H2)
#define HOMECORE_I2C_DEFAULT_SDA_GPIO 0
#else
#define HOMECORE_I2C_DEFAULT_SDA_GPIO 21
#endif

#ifdef CONFIG_HOMECORE_I2C_DEFAULT_SCL_GPIO
#define HOMECORE_I2C_DEFAULT_SCL_GPIO CONFIG_HOMECORE_I2C_DEFAULT_SCL_GPIO
#elif defined(CONFIG_IDF_TARGET_ESP32S3) || defined(CONFIG_IDF_TARGET_ESP32S2)
#define HOMECORE_I2C_DEFAULT_SCL_GPIO 2
#elif defined(CONFIG_IDF_TARGET_ESP32C2) || defined(CONFIG_IDF_TARGET_ESP32C3) || defined(CONFIG_IDF_TARGET_ESP32C5) || defined(CONFIG_IDF_TARGET_ESP32C6) || defined(CONFIG_IDF_TARGET_ESP32C61) || defined(CONFIG_IDF_TARGET_ESP32H2)
#define HOMECORE_I2C_DEFAULT_SCL_GPIO 1
#else
#define HOMECORE_I2C_DEFAULT_SCL_GPIO 22
#endif

#if defined(CONFIG_SOC_WIFI_SUPPORTED) && CONFIG_SOC_WIFI_SUPPORTED
#define HOMECORE_HAS_WIFI 1
#else
#define HOMECORE_HAS_WIFI 0
#endif

#if !defined(CONFIG_IDF_TARGET_ESP32S2) && defined(CONFIG_BT_ENABLED) && CONFIG_BT_ENABLED && defined(CONFIG_BT_NIMBLE_ENABLED) && CONFIG_BT_NIMBLE_ENABLED
#define HOMECORE_HAS_BLE 1
#else
#define HOMECORE_HAS_BLE 0
#endif

#define HOMECORE_HAS_BLE_WIFI_PROVISIONING (HOMECORE_HAS_BLE && HOMECORE_HAS_WIFI)

#define HOMECORE_NVS_NAMESPACE "homecore"

#define HOMECORE_MAX_IO_ITEMS 32
#define HOMECORE_MAX_LOCAL_RULES 16
#define HOMECORE_DEFAULT_HEARTBEAT_SEC 60

/**
 * Console log level this image runs with, when the build sets one.
 *
 * A debug-level line is only formatted on the device when the level allows it,
 * so a production board that runs at WARN pays nothing for the ESP_LOGD/ESP_LOGI
 * calls it never prints. Boards keep the ESP-IDF default (INFO) unless their
 * sdkconfig overlay sets CONFIG_HOMECORE_LOG_LEVEL; a value below that is what
 * "no pressure on the board for logs" means in practice.
 */
#ifdef CONFIG_HOMECORE_LOG_LEVEL
#define HOMECORE_LOG_LEVEL ((int)CONFIG_HOMECORE_LOG_LEVEL)
#endif
#define HOMECORE_RECOVERY_HOLD_MS 3000
#define HOMECORE_FACTORY_RESET_HOLD_MS 10000

/** Default when no role was ever received: every legacy device is a Controller. */
#ifdef CONFIG_HOMECORE_ROLE_DEFAULT
#define HOMECORE_DEFAULT_BOARD_ROLE (strcmp(CONFIG_HOMECORE_ROLE_DEFAULT, "node") == 0 ? 1 : 0)
#else
#define HOMECORE_DEFAULT_BOARD_ROLE 0
#endif
/** 0 = the Node searches all channels for its Controller. */
#define HOMECORE_ESPNOW_CHANNEL_ANY 0
#ifdef CONFIG_HOMECORE_ESPNOW_CHANNEL
#define HOMECORE_DEFAULT_ESPNOW_CHANNEL ((uint8_t)CONFIG_HOMECORE_ESPNOW_CHANNEL)
#else
#define HOMECORE_DEFAULT_ESPNOW_CHANNEL HOMECORE_ESPNOW_CHANNEL_ANY
#endif

typedef struct homecore_config_s {
    char wifi_ssid[64];
    char wifi_pass[64];
    char backend_url[192];
    char pending_pair_code[16];

    // Persistent hardware identity (independent from Wi-Fi and MQTT credentials)
    char identity_key[65];
    // Per-device random 8-char secret used for both BLE Security 1 PoP & Setup AP WPA2
    char setup_pin[16];
    char prov_transport[16];
    bool recovery_mode;
    bool recovery_boot_req;
    bool physical_confirmed;
    char confirm_method[24];

    bool paired;
    char account_id[48];
    char board_instance_id[48];
    char mqtt_host[128];
    uint16_t mqtt_port;
    bool mqtt_tls;
    char mqtt_username[96];
    char mqtt_password[128];
    char mqtt_client_id[96];
    char topic_prefix[160];
    char device_api_token[128];

    // Consolidated config revision & sync tracking
    uint32_t config_revision;
    char config_hash[32];
    uint16_t heartbeat_interval_sec;

    // Unified Controller / Node role. One firmware image runs either role; the
    // role is chosen at runtime by the user in the web console and delivered in
    // the config snapshot. It is persisted so a reboot keeps the device's role,
    // and a 10s BOOT factory reset erases it (device returns to Controller).
    uint8_t board_role;                 // hc_role_t (0 = controller, 1 = node)
    char assigned_controller_id[48];     // Node: the Controller that hosts it
    char assigned_controller_mac[20];    // Node: that Controller's ESP-NOW peer MAC
    uint8_t espnow_channel;              // 0 = follow the Wi-Fi STA channel
    uint8_t node_link_state;             // hc_node_link_t as last persisted
    uint16_t link_epoch;                 // command-dedupe epoch across transitions
    uint32_t last_cmd_seq;               // last executed command sequence number

    // Worker-authorized Controller/Node binding. Only these values are
    // persisted when they change; route telemetry stays in RAM.
    char binding_id[40];                 // persistent binding UUID
    uint32_t binding_generation;         // monotonically increasing assignment epoch
    uint8_t binding_state;               // hc_binding_state_t
    uint8_t cloud_route;                 // hc_cloud_route_t (runtime, not persisted)
} homecore_config_t;

#include "ble_provisioning.h"

typedef enum {
    HC_IO_KIND_SWITCH = 0,
    HC_IO_KIND_DEVICE = 1,
    HC_IO_KIND_SENSOR = 2,
} hc_io_kind_t;

typedef struct {
    char id[48];
    hc_io_kind_t kind;
    int16_t gpio_pin;       /* -1 for I2C sensors bound to the board's default I2C bus */
    bool inverted;
    bool state;
    char driver_type[32];   /* sensor_type (e.g. temperature, temperature_dht22, light) */
    char driver_id[24];     /* canonical driver_id (e.g. bme280, dht22, bh1750) */
    char model[24];         /* hardware model chosen in the sensor editor */
    char physical_id[48];   /* shared physical sensor instance id */
    int16_t aux_pin_a;      /* SCL (I2C) or RX (UART), -1 when board default */
    uint8_t i2c_addr;       /* 0 to use driver default */
} hc_io_entry_t;

// NVS Store
esp_err_t hc_nvs_init(void);
esp_err_t hc_nvs_load_config(homecore_config_t *out);
esp_err_t hc_nvs_save_config(const homecore_config_t *cfg);
void hc_nvs_ensure_identity_key(homecore_config_t *cfg);
void hc_nvs_ensure_setup_pin(homecore_config_t *cfg);
esp_err_t hc_nvs_set_recovery_boot_req(bool req);
esp_err_t hc_nvs_factory_reset(void);
/** Writes binding credentials only when the authoritative values change. */
esp_err_t hc_nvs_save_binding_if_changed(const homecore_config_t *cfg);
esp_err_t hc_nvs_load_io_json(char *buf, size_t max_len);
esp_err_t hc_nvs_save_io_json(const char *json);
/**
 * Small offline snapshot for HomecoreOS-Access: the attendance policy and the
 * authorised-card cache. Never used for attendance records - those live in the
 * `attendq` partition, because NVS is an append-only key/value log and is the
 * wrong place for a high-frequency event queue.
 */
esp_err_t hc_nvs_load_offline_cache(char *buf, size_t max_len);
esp_err_t hc_nvs_save_offline_cache(const char *json);

// Wi-Fi & Unified Local Setup / Recovery Portal
esp_err_t hc_wifi_start(homecore_config_t *cfg, bool allow_ap_portal);
esp_err_t hc_wifi_start_portal_ap(homecore_config_t *cfg);
void hc_wifi_stop_portal_ap(void);
/**
 * True while the temporary `HomecoreOS-Setup-XXXX` access point is up. The
 * supervisor compares this against the provisioning mode so the AP is closed by
 * policy (see `hc_prov_plan_interfaces`) instead of by each exit path
 * remembering to call `hc_wifi_stop_portal_ap()`.
 */
bool hc_wifi_is_portal_ap_active(void);
/** Consumed by the supervisor after a successful local form save. */
bool hc_wifi_take_portal_saved(void);
esp_err_t hc_wifi_apply_new_credentials(homecore_config_t *cfg, const char *ssid, const char *pass);
bool hc_wifi_is_connected(void);
const char *hc_wifi_get_last_error(void);
void hc_wifi_get_mac_uid(char *out_buf, size_t out_len);

// Backend Pairing, Recovery, Config Sync & HTTPS Telemetry
void hc_net_get_sta_ip(char *out, size_t max_len);
esp_err_t hc_pairing_claim_if_needed(homecore_config_t *cfg);

/**
 * Sanitized outcome of the most recent pairing attempt.
 *
 * A board that fails to pair used to answer "rejected or unreachable", which is
 * useless to the user and to support: the actual stage (code expired, recovery
 * proof required, broker not configured, MQTT rejected) was known to the Worker
 * but never reached the browser. This struct carries exactly those facts, and
 * only those facts:
 *
 *   - never a pairing code, MQTT password, device API token or Wi-Fi password;
 *   - `stage`/`reason` are stable tokens the console can translate;
 *   - `http_status` is the Worker's status, or 0 when the request never
 *     completed (no Wi-Fi, DNS, TLS or timeout);
 *   - `message` is the Worker's own human sentence (already sanitized);
 *   - `firmware_message` is what this image observed locally.
 */
typedef struct {
    /** e.g. "pairing_rejected", "pairing_code_expired", "mqtt_auth_failed". */
    char stage[40];
    /** The Worker's `reason` token, "" when the Worker gave none. */
    char reason[40];
    /** Worker's human sentence, bounded; never contains a secret. */
    char message[128];
    /** Worker sentence for "the code was not used", if applicable. */
    char extra[64];
    /** HTTP status of the failed attempt, 0 when it never completed. */
    int http_status;
    /** Last MQTT-level error reported by the client (bounded). */
    char mqtt_error[96];
    /** Local explanation of the same failure, bounded. */
    char firmware_message[128];
    /** True when a pairing attempt (or MQTT/verify step) is failing now. */
    bool failing;
    /** True when the failure killed the code and a new one is needed. */
    bool code_cleared;
    /** Consecutive failed attempts since the last success/retry request. */
    uint32_t attempt_count;
} hc_pairing_diagnostics_t;

const hc_pairing_diagnostics_t *hc_pairing_get_diagnostics(void);

/**
 * Asks the supervisor to bring the next claim attempt forward.
 *
 * Used by the explicit user retry (BLE status page, local setup page, recovery
 * console) so a failure can be retried immediately instead of waiting out the
 * backoff window. It never bypasses a *fatal* failure: a cleared code has to be
 * replaced on the website first.
 */
void hc_pairing_request_retry(void);
/** Consumed by the supervisor once per tick. */
bool hc_pairing_take_retry_request(void);
/** Records the MQTT-level failure that blocked an otherwise-claimed pairing. */
void hc_pairing_note_mqtt_failure(const char *stage, const char *mqtt_error);
/** Records that the board is now verified (clears the failure diagnostics). */
void hc_pairing_note_verified(void);
esp_err_t hc_http_fetch_config(homecore_config_t *cfg);
esp_err_t hc_http_post_heartbeat(homecore_config_t *cfg);
esp_err_t hc_http_post_telemetry(const homecore_config_t *cfg, const char *json_payload);
esp_err_t hc_http_post_authenticated_json(
    const homecore_config_t *cfg,
    const char *path,
    const char *json_payload,
    char **out_resp_buf
);
/**
 * Same POST as above, but also reports the HTTP status and, for a non-2xx
 * answer, the Worker's response body (`*out_err_body`, caller frees).
 *
 * Used by the offline-batch upload so a rejected batch can log the server's
 * own error text instead of a bare ESP_FAIL. The body contains only the
 * Worker's sanitized validation output — never request credentials — and must
 * only ever be logged, never echoed back over MQTT or the console.
 */
esp_err_t hc_http_post_authenticated_json_ex(
    const homecore_config_t *cfg,
    const char *path,
    const char *json_payload,
    char **out_resp_buf,
    int *out_status,
    char **out_err_body
);
/**
 * Authenticated HTTPS GET returning the raw response body.
 *
 * Used by HomecoreOS-Access to fetch its offline bootstrap (policy + card
 * authorisation cache). Declared here rather than in the Access component so
 * the TLS/credential handling stays in one place.
 */
esp_err_t hc_http_get_authenticated(
    const homecore_config_t *cfg,
    const char *path,
    char **out_resp_buf
);

// GPIO / IO / Sensor & Offline Local Automation Manager
esp_err_t hc_io_init(const char *initial_json);
esp_err_t hc_io_apply_config_json(const char *json, bool *out_changed);
uint32_t hc_io_get_config_revision(void);
const char *hc_io_get_config_hash(void);
uint16_t hc_io_get_heartbeat_interval_sec(void);
esp_err_t hc_io_drive_pin(const char *target_id, hc_io_kind_t kind, uint8_t gpio_pin, bool inverted, bool state);
bool hc_io_is_safe_gpio(uint8_t pin);
void hc_io_build_telemetry_json(char *out_buf, size_t out_len);
bool hc_io_evaluate_local_rules(void);

/** How many sensors/switches this board is actually driving right now. */
typedef struct {
    unsigned sensors_total;
    unsigned sensors_reporting;
    unsigned switches_total;
    unsigned switches_reporting;
} hc_io_entity_counts_t;

/**
 * Fills `out` from the live inventory. Returns false only when the IO manager
 * is not initialised, so the caller can report "unknown" instead of zero.
 */
bool hc_io_get_entity_counts(hc_io_entity_counts_t *out);

// OTA Updates
typedef enum {
    HC_OTA_PEND_NONE = 0,
    HC_OTA_PEND_REBOOT_PENDING = 1,
    HC_OTA_PEND_CONFIRMED = 2,
    HC_OTA_PEND_ROLLED_BACK = 3,
    HC_OTA_PEND_FAILED = 4,
} hc_ota_pend_state_t;

typedef struct {
    bool active;
    uint8_t state;
    uint8_t boot_count;
    char history_id[48];
    char release_id[48];
    char target_version[32];
    uint32_t prev_part_addr;
    uint32_t target_part_addr;
    char diag_msg[96];
} hc_ota_pending_t;

const char *hc_get_runtime_fw_version(void);
void hc_ota_start_async(
    const homecore_config_t *cfg,
    const char *release_id,
    const char *history_id,
    const char *target_version
);
void hc_ota_notify_heartbeat_ok(void);
bool hc_ota_needs_heartbeat(void);
bool hc_ota_is_pending_verify(void);
bool hc_ota_is_bootloader_pending_verify(void);
void hc_ota_process_boot_validation(const homecore_config_t *cfg);

// NVS Pending OTA Tracking & Health Check
bool hc_nvs_health_check(void);
esp_err_t hc_nvs_save_ota_pending(const hc_ota_pending_t *pend);
bool hc_nvs_load_ota_pending(hc_ota_pending_t *out);
esp_err_t hc_nvs_clear_ota_pending(void);

// EMQX TLS MQTT Manager
esp_err_t hc_mqtt_start(homecore_config_t *cfg);
void hc_mqtt_stop(void);
bool hc_mqtt_is_started(void);
bool hc_mqtt_is_connected(void);
const char *hc_mqtt_get_last_error(void);
void hc_mqtt_trigger_reconnect(void);
bool hc_mqtt_consume_sync_request(void);

/**
 * How a switch/device command ended on the board that received it.
 *
 * The three outcomes are genuinely different: a command the board refused
 * (unknown switch, malformed payload) is `rejected`, one it accepted but could
 * not apply (GPIO write failure) is `failed`, and one it applied is `applied`.
 * Collapsing them would make an invalid command look like a hardware problem.
 */
typedef enum {
    HC_CMD_APPLIED = 0,
    HC_CMD_REJECTED = 1,
    HC_CMD_FAILED = 2,
} hc_cmd_outcome_t;

/** A short human label for a command outcome (used by console warnings). */
static inline const char *hc_cmd_outcome_status(hc_cmd_outcome_t outcome) {
    if (outcome == HC_CMD_APPLIED) return "executed";
    if (outcome == HC_CMD_REJECTED) return "rejected";
    return "failed";
}

/**
 * Applies a switch/device command JSON payload. `kind` is "switch" or "device".
 * The MQTT handlers and the ESP-NOW relay path share this, so a command executed
 * locally and one relayed through a Controller behave identically.
 *
 * It reports *why* a command did not run, so the caller can distinguish a
 * rejected command from a failed one.
 */
hc_cmd_outcome_t hc_command_apply_outcome(const char *kind, const char *json);
void hc_mqtt_publish_status(const char *status_str);
void hc_mqtt_publish_telemetry(const char *json_payload);
void hc_mqtt_publish_config_ack(uint32_t revision, const char *hash);
void hc_mqtt_publish_ota_progress(const char *history_id, const char *status, int progress_pct);
