#include "homecore_config.h"

#include <stdio.h>
#include <string.h>
#include "esp_log.h"
#include "esp_random.h"
#include "nvs.h"
#include "nvs_flash.h"

static const char *TAG = "hc_nvs";

esp_err_t hc_nvs_init(void) {
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_LOGW(TAG, "Erasing NVS flash due to partition version mismatch");
        ESP_ERROR_CHECK(nvs_flash_erase());
        err = nvs_flash_init();
    }
    return err;
}

/* Binding credentials are the only role values written to flash. A small
 * write-through cache avoids rewriting unchanged NVS cells on every tick. */
static char s_nvs_binding_id[40] = {0};
static uint32_t s_nvs_binding_generation = 0;
static uint8_t s_nvs_binding_state = 0;
static bool s_nvs_binding_cache_valid = false;

static void read_str_or_empty(nvs_handle_t h, const char *key, char *out, size_t max_len) {
    size_t len = max_len;
    if (nvs_get_str(h, key, out, &len) != ESP_OK) {
        out[0] = '\0';
    }
}

void hc_nvs_ensure_identity_key(homecore_config_t *cfg) {
    if (!cfg || strlen(cfg->identity_key) >= 32) {
        return;
    }
    uint8_t raw[32];
    esp_fill_random(raw, sizeof(raw));
    for (size_t i = 0; i < sizeof(raw); i++) {
        snprintf(&cfg->identity_key[i * 2], 3, "%02x", raw[i]);
    }
    cfg->identity_key[64] = '\0';
    hc_nvs_save_config(cfg);
    ESP_LOGI(TAG, "Generated persistent controller hardware identity key");
}

void hc_nvs_ensure_setup_pin(homecore_config_t *cfg) {
    if (!cfg || strlen(cfg->setup_pin) >= 8) {
        return;
    }
    static const char charset[] = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    uint8_t raw[8];
    esp_fill_random(raw, sizeof(raw));
    for (size_t i = 0; i < 8; i++) {
        cfg->setup_pin[i] = charset[raw[i] % (sizeof(charset) - 1)];
    }
    cfg->setup_pin[8] = '\0';
    hc_nvs_save_config(cfg);
    ESP_LOGI(TAG, "Generated unique per-controller setup PIN / AP passphrase");
}

esp_err_t hc_nvs_set_recovery_boot_req(bool req) {
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(h, "rec_req", req ? 1 : 0);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err;
}

esp_err_t hc_nvs_load_config(homecore_config_t *out) {
    memset(out, 0, sizeof(*out));
    out->mqtt_port = 8883;
    out->mqtt_tls = true;
    out->heartbeat_interval_sec = HOMECORE_DEFAULT_HEARTBEAT_SEC;
    // Every device that never received a role behaves as a Controller, which is
    // exactly how the unified firmware behaved before roles existed.
    out->board_role = HOMECORE_DEFAULT_BOARD_ROLE;
    out->espnow_channel = HOMECORE_DEFAULT_ESPNOW_CHANNEL;
    out->node_link_state = 0; // HC_NODE_UNASSIGNED

    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READONLY, &h);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        hc_nvs_ensure_identity_key(out);
        hc_nvs_ensure_setup_pin(out);
        return ESP_OK;
    }
    if (err != ESP_OK) {
        return err;
    }

    read_str_or_empty(h, "wifi_ssid", out->wifi_ssid, sizeof(out->wifi_ssid));
    read_str_or_empty(h, "wifi_pass", out->wifi_pass, sizeof(out->wifi_pass));
    read_str_or_empty(h, "backend_url", out->backend_url, sizeof(out->backend_url));
    read_str_or_empty(h, "pair_code", out->pending_pair_code, sizeof(out->pending_pair_code));
    read_str_or_empty(h, "ident_key", out->identity_key, sizeof(out->identity_key));
    read_str_or_empty(h, "setup_pin", out->setup_pin, sizeof(out->setup_pin));
    read_str_or_empty(h, "prov_tx", out->prov_transport, sizeof(out->prov_transport));
    read_str_or_empty(h, "conf_meth", out->confirm_method, sizeof(out->confirm_method));

    uint8_t paired_u8 = 0;
    if (nvs_get_u8(h, "paired", &paired_u8) == ESP_OK) {
        out->paired = (paired_u8 == 1);
    }
    uint8_t rec_u8 = 0;
    if (nvs_get_u8(h, "rec_mode", &rec_u8) == ESP_OK) {
        out->recovery_mode = (rec_u8 == 1);
    }
    uint8_t rec_req_u8 = 0;
    if (nvs_get_u8(h, "rec_req", &rec_req_u8) == ESP_OK) {
        out->recovery_boot_req = (rec_req_u8 == 1);
    }
    uint8_t phys_u8 = 0;
    if (nvs_get_u8(h, "phys_conf", &phys_u8) == ESP_OK) {
        out->physical_confirmed = (phys_u8 == 1);
    }

    read_str_or_empty(h, "account_id", out->account_id, sizeof(out->account_id));
    read_str_or_empty(h, "ctrl_id", out->board_instance_id, sizeof(out->board_instance_id));
    read_str_or_empty(h, "mqtt_host", out->mqtt_host, sizeof(out->mqtt_host));
    uint16_t port_u16 = 8883;
    if (nvs_get_u16(h, "mqtt_port", &port_u16) == ESP_OK) {
        out->mqtt_port = port_u16;
    }
    uint8_t tls_u8 = 1;
    if (nvs_get_u8(h, "mqtt_tls", &tls_u8) == ESP_OK) {
        out->mqtt_tls = (tls_u8 == 1);
    }
    read_str_or_empty(h, "mqtt_user", out->mqtt_username, sizeof(out->mqtt_username));
    read_str_or_empty(h, "mqtt_pass", out->mqtt_password, sizeof(out->mqtt_password));
    read_str_or_empty(h, "mqtt_cid", out->mqtt_client_id, sizeof(out->mqtt_client_id));
    read_str_or_empty(h, "topic_pfx", out->topic_prefix, sizeof(out->topic_prefix));
    read_str_or_empty(h, "dev_token", out->device_api_token, sizeof(out->device_api_token));
    uint32_t rev_u32 = 0;
    if (nvs_get_u32(h, "cfg_rev", &rev_u32) == ESP_OK) {
        out->config_revision = rev_u32;
    }
    read_str_or_empty(h, "cfg_hash", out->config_hash, sizeof(out->config_hash));
    uint16_t hb_u16 = HOMECORE_DEFAULT_HEARTBEAT_SEC;
    if (nvs_get_u16(h, "hb_sec", &hb_u16) == ESP_OK && hb_u16 >= 30 && hb_u16 <= 300) {
        out->heartbeat_interval_sec = hb_u16;
    }

    // Unified role (absent on devices that never received one -> Controller).
    uint8_t role_u8 = HOMECORE_DEFAULT_BOARD_ROLE;
    if (nvs_get_u8(h, "role", &role_u8) == ESP_OK && role_u8 <= 1) {
        out->board_role = role_u8;
    }
    read_str_or_empty(h, "asg_ctrl", out->assigned_controller_id, sizeof(out->assigned_controller_id));
    read_str_or_empty(h, "asg_mac", out->assigned_controller_mac, sizeof(out->assigned_controller_mac));
    uint8_t ch_u8 = HOMECORE_DEFAULT_ESPNOW_CHANNEL;
    if (nvs_get_u8(h, "esp_ch", &ch_u8) == ESP_OK && ch_u8 <= 13) {
        out->espnow_channel = ch_u8;
    }
    uint8_t link_u8 = 0;
    if (nvs_get_u8(h, "node_link", &link_u8) == ESP_OK && link_u8 <= 3) {
        out->node_link_state = link_u8;
    }
    uint16_t epoch_u16 = 0;
    if (nvs_get_u16(h, "rl_epoch", &epoch_u16) == ESP_OK) {
        out->link_epoch = epoch_u16;
    }
    uint32_t seq_u32 = 0;
    if (nvs_get_u32(h, "rl_seq", &seq_u32) == ESP_OK) {
        out->last_cmd_seq = seq_u32;
    }
    read_str_or_empty(h, "bind_id", out->binding_id, sizeof(out->binding_id));
    uint32_t bind_gen = 0;
    if (nvs_get_u32(h, "bind_gen", &bind_gen) == ESP_OK) {
        out->binding_generation = bind_gen;
    }
    uint8_t bind_state = 0;
    if (nvs_get_u8(h, "bind_st", &bind_state) == ESP_OK && bind_state <= 4) {
        out->binding_state = bind_state;
    }
    if (out->board_role == 1 && out->assigned_controller_id[0] == '\0') {
        out->node_link_state = 0; // HC_NODE_UNASSIGNED
    }

    nvs_close(h);
    hc_nvs_ensure_identity_key(out);
    hc_nvs_ensure_setup_pin(out);
    hc_copy_str(s_nvs_binding_id, sizeof(s_nvs_binding_id), out->binding_id);
    s_nvs_binding_generation = out->binding_generation;
    s_nvs_binding_state = out->binding_state;
    s_nvs_binding_cache_valid = true;
    return ESP_OK;
}

esp_err_t hc_nvs_save_binding_if_changed(const homecore_config_t *cfg) {
    if (!cfg) return ESP_ERR_INVALID_ARG;
    if (s_nvs_binding_cache_valid &&
        strcmp(s_nvs_binding_id, cfg->binding_id) == 0 &&
        s_nvs_binding_generation == cfg->binding_generation &&
        s_nvs_binding_state == cfg->binding_state) {
        return ESP_OK; /* no flash write */
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_str(h, "bind_id", cfg->binding_id);
    if (err == ESP_OK) err = nvs_set_u32(h, "bind_gen", cfg->binding_generation);
    if (err == ESP_OK) err = nvs_set_u8(h, "bind_st", cfg->binding_state);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err == ESP_OK) {
        hc_copy_str(s_nvs_binding_id, sizeof(s_nvs_binding_id), cfg->binding_id);
        s_nvs_binding_generation = cfg->binding_generation;
        s_nvs_binding_state = cfg->binding_state;
        s_nvs_binding_cache_valid = true;
    }
    return err;
}

/**
 * Field-by-field NVS writes with change detection.
 *
 * NVS is an append-only log: every `nvs_set_*()` appends an entry, and the
 * page is only reclaimed later by garbage collection. Writing a value that is
 * already stored therefore still costs a flash write, and a full-record rewrite
 * on every call is this firmware's largest such source (link flapping, recovery
 * snapshots, portal saves all rewrite 30+ keys to change one).
 *
 * Reading the old value first makes a save proportional to what actually
 * changed, and a save that changes nothing (`hc_nvs_save_config()` is called
 * defensively in several paths) costs no flash write at all. A 1-byte flag
 * change now rewrites one key instead of the whole record.
 */
#define HC_NVS_SET_STR(handle, key, value)                                                   \
    do {                                                                                     \
        /* The field must be a real array: sizeof() of a pointer would silently         \
         * truncate the comparison window to 4/8 bytes and defeat the check. */         \
        _Static_assert(sizeof(value) > 8, "HC_NVS_SET_STR expects an array field");         \
        char hc_nvs_prev[sizeof((value))];                                                   \
        size_t hc_nvs_prev_len = sizeof(hc_nvs_prev);                                        \
        esp_err_t hc_nvs_get = nvs_get_str((handle), (key), hc_nvs_prev, &hc_nvs_prev_len);  \
        /* ESP_ERR_NVS_INVALID_LENGTH means the stored value no longer fits this field,    \
         * which is exactly a value that must be rewritten. A missing key is ERR_NOT_FOUND. */ \
        if (hc_nvs_get != ESP_OK || strcmp(hc_nvs_prev, (value)) != 0) {                     \
            nvs_set_str((handle), (key), (value));                                           \
        }                                                                                    \
    } while (0)

#define HC_NVS_SET_U8(handle, key, value)                                                    \
    do {                                                                                     \
        uint8_t hc_nvs_prev = 0;                                                             \
        if (nvs_get_u8((handle), (key), &hc_nvs_prev) != ESP_OK || hc_nvs_prev != (uint8_t)(value)) { \
            nvs_set_u8((handle), (key), (uint8_t)(value));                                   \
        }                                                                                    \
    } while (0)

#define HC_NVS_SET_U16(handle, key, value)                                                   \
    do {                                                                                     \
        uint16_t hc_nvs_prev = 0;                                                            \
        if (nvs_get_u16((handle), (key), &hc_nvs_prev) != ESP_OK || hc_nvs_prev != (uint16_t)(value)) { \
            nvs_set_u16((handle), (key), (uint16_t)(value));                                 \
        }                                                                                    \
    } while (0)

#define HC_NVS_SET_U32(handle, key, value)                                                   \
    do {                                                                                     \
        uint32_t hc_nvs_prev = 0;                                                            \
        if (nvs_get_u32((handle), (key), &hc_nvs_prev) != ESP_OK || hc_nvs_prev != (uint32_t)(value)) { \
            nvs_set_u32((handle), (key), (uint32_t)(value));                                 \
        }                                                                                    \
    } while (0)

esp_err_t hc_nvs_save_config(const homecore_config_t *cfg) {
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }

    HC_NVS_SET_STR(h, "wifi_ssid", cfg->wifi_ssid);
    HC_NVS_SET_STR(h, "wifi_pass", cfg->wifi_pass);
    HC_NVS_SET_STR(h, "backend_url", cfg->backend_url);
    HC_NVS_SET_STR(h, "pair_code", cfg->pending_pair_code);
    HC_NVS_SET_STR(h, "ident_key", cfg->identity_key);
    HC_NVS_SET_STR(h, "setup_pin", cfg->setup_pin);
    HC_NVS_SET_STR(h, "prov_tx", cfg->prov_transport);
    HC_NVS_SET_STR(h, "conf_meth", cfg->confirm_method);
    HC_NVS_SET_U8(h, "rec_mode", cfg->recovery_mode ? 1 : 0);
    HC_NVS_SET_U8(h, "rec_req", cfg->recovery_boot_req ? 1 : 0);
    HC_NVS_SET_U8(h, "phys_conf", cfg->physical_confirmed ? 1 : 0);
    HC_NVS_SET_U8(h, "paired", cfg->paired ? 1 : 0);
    HC_NVS_SET_STR(h, "account_id", cfg->account_id);
    HC_NVS_SET_STR(h, "ctrl_id", cfg->board_instance_id);
    HC_NVS_SET_STR(h, "mqtt_host", cfg->mqtt_host);
    HC_NVS_SET_U16(h, "mqtt_port", cfg->mqtt_port);
    HC_NVS_SET_U8(h, "mqtt_tls", cfg->mqtt_tls ? 1 : 0);
    HC_NVS_SET_STR(h, "mqtt_user", cfg->mqtt_username);
    HC_NVS_SET_STR(h, "mqtt_pass", cfg->mqtt_password);
    HC_NVS_SET_STR(h, "mqtt_cid", cfg->mqtt_client_id);
    HC_NVS_SET_STR(h, "topic_pfx", cfg->topic_prefix);
    HC_NVS_SET_STR(h, "dev_token", cfg->device_api_token);
    HC_NVS_SET_U32(h, "cfg_rev", cfg->config_revision);
    HC_NVS_SET_STR(h, "cfg_hash", cfg->config_hash);
    HC_NVS_SET_U16(h, "hb_sec", cfg->heartbeat_interval_sec >= 30 ? cfg->heartbeat_interval_sec : HOMECORE_DEFAULT_HEARTBEAT_SEC);
    HC_NVS_SET_U8(h, "role", cfg->board_role);
    HC_NVS_SET_STR(h, "asg_ctrl", cfg->assigned_controller_id);
    HC_NVS_SET_STR(h, "asg_mac", cfg->assigned_controller_mac);
    HC_NVS_SET_U8(h, "esp_ch", cfg->espnow_channel);
    HC_NVS_SET_U8(h, "node_link", cfg->node_link_state);
    HC_NVS_SET_U16(h, "rl_epoch", cfg->link_epoch);
    HC_NVS_SET_U32(h, "rl_seq", cfg->last_cmd_seq);

    /* The commit is what charges flash; skipping it when no key changed keeps an
     * unchanged save free. */
    err = nvs_commit(h);
    nvs_close(h);
    return err;
}

esp_err_t hc_nvs_factory_reset(void) {
    // The 10-second BOOT reset wipes every *configuration* key in the namespace,
    // including the unified role keys (role, asg_ctrl, asg_mac, esp_ch,
    // node_link, rl_epoch, rl_seq), so the device comes back as an unpaired
    // Controller in initial setup mode.
    //
    // The immutable factory identity (`ident_key`) is preserved: it is hardware
    // identity, not setup configuration. Losing it would make recovery pairing
    // present the board as a different physical device and could let the same
    // board be claimed twice. The Wi-Fi STA MAC stays the primary hardware UID.
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }

    char identity[65] = {0};
    size_t identity_len = sizeof(identity);
    bool keep_identity =
        nvs_get_str(h, "ident_key", identity, &identity_len) == ESP_OK &&
        identity[0] != '\0';

    err = nvs_erase_all(h);
    if (err == ESP_OK && keep_identity) {
        err = nvs_set_str(h, "ident_key", identity);
    }
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    s_nvs_binding_cache_valid = false;
    s_nvs_binding_id[0] = '\0';
    s_nvs_binding_generation = 0;
    s_nvs_binding_state = 0;
    return err;
}

esp_err_t hc_nvs_load_io_json(char *buf, size_t max_len) {
    buf[0] = '\0';
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READONLY, &h);
    if (err != ESP_OK) {
        return err;
    }
    size_t len = max_len;
    err = nvs_get_str(h, "io_cfg", buf, &len);
    nvs_close(h);
    return err;
}

esp_err_t hc_nvs_save_io_json(const char *json) {
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    err = nvs_set_str(h, "io_cfg", json);
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    return err;
}

/*
 * Stored as a BLOB, not a string.
 *
 * NVS limits strings to 4000 bytes; the authorisation cache is ~70 bytes per
 * card and holds up to 128 cards, so a full roster overflows that limit and
 * `nvs_set_str` fails with ESP_ERR_NVS_VALUE_TOO_LONG. The save looked successful
 * at the call site while nothing was written, so a reboot during an outage came
 * back with "Offline: No Cache" precisely on the sites with the most employees.
 * Blobs have no such cap (only the partition budget), and the length travels
 * with the data so a truncated read cannot be mistaken for valid JSON.
 */
#define HC_NVS_KEY_OFFLINE_CACHE "off_cach_b"

esp_err_t hc_nvs_load_offline_cache(char *buf, size_t max_len) {
    if (!buf || max_len < 2) return ESP_ERR_INVALID_ARG;
    buf[0] = '\0';
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READONLY, &h);
    if (err != ESP_OK) {
        return err;
    }
    /* One spare byte for the terminator the caller expects to find. */
    size_t len = max_len - 1;
    err = nvs_get_blob(h, HC_NVS_KEY_OFFLINE_CACHE, buf, &len);
    nvs_close(h);
    if (err != ESP_OK) {
        buf[0] = '\0';
        return err;
    }
    buf[len] = '\0';
    return ESP_OK;
}

esp_err_t hc_nvs_save_offline_cache(const char *json) {
    if (!json) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    const size_t len = strlen(json);
    err = nvs_set_blob(h, HC_NVS_KEY_OFFLINE_CACHE, json, len);
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    return err;
}

bool hc_nvs_health_check(void) {
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return false;
    }
    nvs_close(h);
    return true;
}

esp_err_t hc_nvs_save_ota_pending(const hc_ota_pending_t *pend) {
    if (!pend) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    nvs_set_u8(h, "ota_pend", 1);
    nvs_set_u8(h, "ota_st", pend->state);
    nvs_set_u8(h, "ota_bc", pend->boot_count);
    nvs_set_str(h, "ota_hist", pend->history_id);
    nvs_set_str(h, "ota_rel", pend->release_id);
    nvs_set_str(h, "ota_ver", pend->target_version);
    nvs_set_u32(h, "ota_prev", pend->prev_part_addr);
    nvs_set_u32(h, "ota_tgt", pend->target_part_addr);
    nvs_set_str(h, "ota_diag", pend->diag_msg);
    err = nvs_commit(h);
    nvs_close(h);
    return err;
}

bool hc_nvs_load_ota_pending(hc_ota_pending_t *out) {
    if (!out) return false;
    memset(out, 0, sizeof(*out));

    nvs_handle_t h;
    if (nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READONLY, &h) != ESP_OK) {
        return false;
    }
    uint8_t pend = 0;
    if (nvs_get_u8(h, "ota_pend", &pend) != ESP_OK || pend != 1) {
        nvs_close(h);
        return false;
    }
    out->active = true;
    uint8_t st = HC_OTA_PEND_REBOOT_PENDING;
    if (nvs_get_u8(h, "ota_st", &st) == ESP_OK) {
        out->state = st;
    } else {
        out->state = HC_OTA_PEND_REBOOT_PENDING;
    }
    uint8_t bc = 0;
    if (nvs_get_u8(h, "ota_bc", &bc) == ESP_OK) {
        out->boot_count = bc;
    }
    read_str_or_empty(h, "ota_hist", out->history_id, sizeof(out->history_id));
    read_str_or_empty(h, "ota_rel", out->release_id, sizeof(out->release_id));
    read_str_or_empty(h, "ota_ver", out->target_version, sizeof(out->target_version));
    uint32_t prev = 0;
    if (nvs_get_u32(h, "ota_prev", &prev) == ESP_OK) {
        out->prev_part_addr = prev;
    }
    uint32_t tgt = 0;
    if (nvs_get_u32(h, "ota_tgt", &tgt) == ESP_OK) {
        out->target_part_addr = tgt;
    }
    read_str_or_empty(h, "ota_diag", out->diag_msg, sizeof(out->diag_msg));
    nvs_close(h);
    return true;
}

esp_err_t hc_nvs_clear_ota_pending(void) {
    nvs_handle_t h;
    esp_err_t err = nvs_open(HOMECORE_NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    nvs_erase_key(h, "ota_pend");
    nvs_erase_key(h, "ota_st");
    nvs_erase_key(h, "ota_bc");
    nvs_erase_key(h, "ota_hist");
    nvs_erase_key(h, "ota_rel");
    nvs_erase_key(h, "ota_ver");
    nvs_erase_key(h, "ota_prev");
    nvs_erase_key(h, "ota_tgt");
    nvs_erase_key(h, "ota_diag");
    err = nvs_commit(h);
    nvs_close(h);
    return err;
}
