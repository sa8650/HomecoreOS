#include "access_config_bridge.h"
#include <string.h>
#include "access_buzzer.h"
#include "access_display.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "hc_board_capabilities_selected.h"
#include "rc522_driver.h"
#include "role_runtime.h"
#include "runtime_health.h"

static const char *TAG = "hc_access_cfg";

static SemaphoreHandle_t s_rt_mutex = NULL;
static hc_access_runtime_t s_rt;
static uint32_t s_cfg_revision = 0;
static char s_cfg_hash[32] = {0};
static uint16_t s_heartbeat_sec = 45;
static bool s_rc522_ok = false;
static uint8_t s_rc522_ver = 0;

void hc_access_lock(void) {
    if (s_rt_mutex) xSemaphoreTake(s_rt_mutex, portMAX_DELAY);
}

void hc_access_unlock(void) {
    if (s_rt_mutex) xSemaphoreGive(s_rt_mutex);
}

hc_access_runtime_t *hc_access_runtime_ptr(void) {
    return &s_rt;
}

bool hc_access_is_rc522_ready(void) {
    return s_rc522_ok && hc_rc522_is_ready();
}

uint8_t hc_access_get_rc522_version(void) {
    return s_rc522_ver;
}

static int16_t read_pin_field(cJSON *pins_obj, const char *key, int16_t fallback) {
    cJSON *item = cJSON_GetObjectItem(pins_obj, key);
    if (cJSON_IsNumber(item)) {
        return (int16_t)item->valueint;
    }
    return fallback;
}

/**
 * Brings up the reader, retrying a module that is not answering yet.
 *
 * The MFRC522's 3.3 V rail comes up after the ESP32's on many boards (the
 * regulator and the bulk capacitors on the module's carrier). Probing the
 * version register once, immediately after boot, therefore fails on a
 * *healthy* module often enough that a reader would come up dead until the next
 * power cycle. Three bounded probes 100 ms apart cost 200 ms once at boot and
 * remove that whole class of false "no reader" reports.
 *
 * A module that still does not answer is reported honestly — as an ERROR with
 * the concrete checks (3.3 V only, never 5 V; SPI wiring) and as a peripheral
 * error in the heartbeat, so the failure is visible in HomecoreOS instead of
 * only on a serial cable.
 */
static bool bring_up_rc522(const hc_access_pin_config_t *pins) {
    hc_rc522_pins_t spi_pins = {
        .sck_gpio = pins->rc522_sck,
        .mosi_gpio = pins->rc522_mosi,
        .miso_gpio = pins->rc522_miso,
        .cs_gpio = pins->rc522_cs,
        .rst_gpio = pins->rc522_rst,
    };
    uint8_t ver = 0;
    for (int attempt = 0; attempt < 3; attempt++) {
        if (hc_rc522_init(&spi_pins, &ver) == ESP_OK) {
            s_rc522_ver = ver;
            return true;
        }
        if (attempt < 2) vTaskDelay(pdMS_TO_TICKS(100));
    }
    s_rc522_ver = ver;
    ESP_LOGE(
        TAG,
        "MFRC522 did not answer (version=0x%02X). Power it from 3.3 V only (5 V damages it), "
        "check SCK=%d MOSI=%d MISO=%d CS=%d RST=%d and the common ground.",
        ver,
        pins->rc522_sck,
        pins->rc522_mosi,
        pins->rc522_miso,
        pins->rc522_cs,
        pins->rc522_rst
    );
    hc_runtime_health_note_peripheral_error("rc522_no_response");
    return false;
}

static void apply_hardware_drivers(const hc_access_pin_config_t *pins) {
    if (hc_access_buzzer_init(pins->buzzer) == ESP_OK) {
        hc_access_buzzer_play(HC_BUZZER_BOOT_READY);
    } else {
        /* A silent reader is still a working reader; this is a diagnostic, not
         * a fault that stops attendance. */
        hc_runtime_health_note_peripheral_error("buzzer_init_failed");
    }

    s_rc522_ok = bring_up_rc522(pins);

    if (pins->display_type != HC_DISPLAY_NONE) {
        if (hc_access_display_init(pins->display_type, pins->display_sda, pins->display_scl) != ESP_OK) {
            hc_runtime_health_note_peripheral_error("display_init_failed");
        }
    } else {
        hc_access_display_deinit();
    }
}

esp_err_t hc_access_bridge_init(uint32_t boot_session_id) {
    if (!s_rt_mutex) {
        s_rt_mutex = xSemaphoreCreateMutex();
        if (!s_rt_mutex) return ESP_ERR_NO_MEM;
    }
    hc_access_lock();
    hc_access_runtime_init(&s_rt, boot_session_id);
    hc_access_unlock();

    // Restore ONLY peripheral pin/display config from NVS (never personnel/card data)
    char saved_json[2048] = {0};
    if (hc_nvs_load_io_json(saved_json, sizeof(saved_json)) == ESP_OK && strlen(saved_json) > 2) {
        bool changed = false;
        hc_io_apply_config_json(saved_json, &changed);
    }
    return ESP_OK;
}

esp_err_t hc_io_init(const char *initial_json) {
    if (initial_json && strlen(initial_json) > 2) {
        bool changed = false;
        return hc_io_apply_config_json(initial_json, &changed);
    }
    return ESP_OK;
}

esp_err_t hc_io_apply_config_json(const char *json, bool *out_changed) {
    if (out_changed) *out_changed = false;
    if (!json || strlen(json) == 0) return ESP_ERR_INVALID_ARG;

    cJSON *root = cJSON_Parse(json);
    if (!root) return ESP_ERR_INVALID_ARG;

    cJSON *not_mod = cJSON_GetObjectItem(root, "notModified");
    if (cJSON_IsBool(not_mod) && cJSON_IsTrue(not_mod)) {
        cJSON_Delete(root);
        return ESP_OK;
    }

    cJSON *rev_j = cJSON_GetObjectItem(root, "revision");
    cJSON *hash_j = cJSON_GetObjectItem(root, "hash");
    cJSON *hb_j = cJSON_GetObjectItem(root, "heartbeatIntervalSec");
    cJSON *proj = cJSON_GetObjectItem(root, "project");

    bool changed = false;
    if (cJSON_IsNumber(rev_j) && (uint32_t)rev_j->valuedouble != s_cfg_revision) {
        s_cfg_revision = (uint32_t)rev_j->valuedouble;
        changed = true;
    }
    if (cJSON_IsString(hash_j) && hash_j->valuestring) {
        if (strcmp(s_cfg_hash, hash_j->valuestring) != 0) {
            hc_copy_str(s_cfg_hash, sizeof(s_cfg_hash), hash_j->valuestring);
            changed = true;
        }
    }
    if (cJSON_IsNumber(hb_j) && hb_j->valueint >= 15 && hb_j->valueint <= 300) {
        s_heartbeat_sec = (uint16_t)hb_j->valueint;
    }

    if (cJSON_IsObject(proj)) {
        hc_access_pin_config_t next_pins;
        hc_access_pin_config_defaults(&next_pins);

        cJSON *disp_j = cJSON_GetObjectItem(proj, "displayType");
        if (cJSON_IsString(disp_j) && disp_j->valuestring) {
            if (strcmp(disp_j->valuestring, "ssd1306_oled") == 0) {
                next_pins.display_type = HC_DISPLAY_SSD1306_OLED;
            } else if (strcmp(disp_j->valuestring, "hd44780_i2c") == 0) {
                next_pins.display_type = HC_DISPLAY_HD44780_I2C;
            }
        }

        cJSON *deb_j = cJSON_GetObjectItem(proj, "scanDebounceMs");
        if (cJSON_IsNumber(deb_j) && deb_j->valueint >= 1000 && deb_j->valueint <= 60000) {
            next_pins.debounce_ms = (uint32_t)deb_j->valueint;
        }

        cJSON *pins_j = cJSON_GetObjectItem(proj, "pins");
        if (cJSON_IsObject(pins_j)) {
            next_pins.rc522_sck = read_pin_field(pins_j, "rc522_sck", -1);
            next_pins.rc522_mosi = read_pin_field(pins_j, "rc522_mosi", -1);
            next_pins.rc522_miso = read_pin_field(pins_j, "rc522_miso", -1);
            next_pins.rc522_cs = read_pin_field(pins_j, "rc522_cs", -1);
            next_pins.rc522_rst = read_pin_field(pins_j, "rc522_rst", -1);
            next_pins.buzzer = read_pin_field(pins_j, "buzzer", -1);
            next_pins.display_sda = read_pin_field(pins_j, "display_sda", -1);
            next_pins.display_scl = read_pin_field(pins_j, "display_scl", -1);
        }

        char err_msg[96] = {0};
        if (hc_access_validate_pins(&next_pins, err_msg, sizeof(err_msg))) {
            bool pins_differ = false;
            hc_access_lock();
            if (!s_rt.configured || memcmp(&s_rt.pins, &next_pins, sizeof(next_pins)) != 0) {
                pins_differ = true;
                s_rt.pins = next_pins;
                s_rt.configured = true;
            }
            cJSON *pid_j = cJSON_GetObjectItem(proj, "projectId");
            if (cJSON_IsString(pid_j) && pid_j->valuestring) {
                hc_copy_str(s_rt.project_id, sizeof(s_rt.project_id), pid_j->valuestring);
            }
            cJSON *slug_j = cJSON_GetObjectItem(proj, "slug");
            if (cJSON_IsString(slug_j) && slug_j->valuestring) {
                hc_copy_str(s_rt.project_slug, sizeof(s_rt.project_slug), slug_j->valuestring);
            }
            hc_access_unlock();

            if (pins_differ) {
                apply_hardware_drivers(&next_pins);
                changed = true;
            }
            // Persist ONLY hardware pin snapshot JSON to NVS
            cJSON *persist = cJSON_CreateObject();
            if (persist) {
                cJSON_AddNumberToObject(persist, "revision", (double)s_cfg_revision);
                cJSON_AddStringToObject(persist, "hash", s_cfg_hash);
                cJSON_AddItemReferenceToObject(persist, "project", proj);
                char *clean_str = cJSON_PrintUnformatted(persist);
                if (clean_str) {
                    hc_nvs_save_io_json(clean_str);
                    cJSON_free(clean_str);
                }
                cJSON_Delete(persist);
            }
        } else {
            ESP_LOGW(TAG, "Rejected invalid project pin config: %s", err_msg);
        }
    }

    cJSON_Delete(root);
    if (out_changed) *out_changed = changed;
    return ESP_OK;
}

uint32_t hc_io_get_config_revision(void) {
    return s_cfg_revision;
}

const char *hc_io_get_config_hash(void) {
    return s_cfg_hash;
}

uint16_t hc_io_get_heartbeat_interval_sec(void) {
    return s_heartbeat_sec;
}

bool hc_io_get_entity_counts(hc_io_entity_counts_t *out) {
    if (!out) return false;
    memset(out, 0, sizeof(*out));
    return true;
}

void hc_access_run_hardware_self_test(cJSON *out_report) {
    uint8_t ver = 0;
    bool rc522_ok = hc_rc522_self_test_version(&ver);
    s_rc522_ok = rc522_ok;
    s_rc522_ver = ver;

    bool buzzer_ok = hc_access_buzzer_is_ready();
    if (buzzer_ok) {
        hc_access_buzzer_play(HC_BUZZER_BOOT_READY);
    }

    hc_access_lock();
    hc_access_display_type_t dtype = s_rt.pins.display_type;
    bool configured = s_rt.configured;
    hc_access_unlock();

    bool display_ok = (dtype == HC_DISPLAY_NONE) ? true : hc_access_display_is_ready();

    if (out_report) {
        char ver_hex[8];
        snprintf(ver_hex, sizeof(ver_hex), "0x%02X", ver);
        cJSON_AddBoolToObject(out_report, "configured", configured);
        cJSON_AddBoolToObject(out_report, "rc522Ok", rc522_ok);
        cJSON_AddStringToObject(out_report, "rc522VersionHex", ver_hex);
        cJSON_AddBoolToObject(out_report, "buzzerOk", buzzer_ok);
        cJSON_AddBoolToObject(out_report, "displayOk", display_ok);
        cJSON_AddStringToObject(out_report, "firmwareFamily", HOMECORE_FIRMWARE_FAMILY);
        cJSON_AddStringToObject(out_report, "firmwareVersion", hc_get_runtime_fw_version());
        cJSON_AddStringToObject(out_report, "boardSlug", HOMECORE_BOARD_SLUG);
    }
}

// ---------------- Direct-cloud role bridge ----------------
// HomecoreOS-Access is a dedicated attendance reader, not a smart-home
// Controller or Node. It always connects directly (Wi-Fi station + TLS MQTT
// to EMQX) and reports role "access" so it can never be mistaken for — or
// converted into — a Controller/Node board. These stubs satisfy the shared
// recovery/pairing code that links against the role interface; the Access
// image never links the smart-home role runtime.

bool hc_role_apply_snapshot(homecore_config_t *cfg, const char *snapshot_json) {
    (void)cfg;
    (void)snapshot_json;
    return false;
}

void hc_role_fill_heartbeat(const homecore_config_t *cfg, cJSON *root) {
    (void)cfg;
    if (!root) return;
    cJSON_AddStringToObject(root, "role", "access");
    cJSON_AddStringToObject(root, "cm", "wifi_mqtt");
}

bool hc_role_is_node(void) {
    return false;
}

bool hc_role_wants_mqtt(void) {
    return true;
}

void hc_role_request_relink(homecore_config_t *cfg) {
    (void)cfg;
}
