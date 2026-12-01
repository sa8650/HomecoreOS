#include "access_config_bridge.h"
#include "esp_err.h"
#include <stdlib.h>
#include <string.h>
#include "access_buzzer.h"
#include "attendance_policy.h"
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


/* --- Offline bootstrap: policy + authorisation cache --------------------- */

/** Reads "HH:MM" into minutes of day; leaves the default on malformed input. */
static uint16_t read_hhmm(cJSON *obj, const char *key, uint16_t fallback) {
    cJSON *item = cJSON_GetObjectItem(obj, key);
    uint16_t minutes = 0;
    if (cJSON_IsString(item) && item->valuestring &&
        hc_policy_parse_hhmm(item->valuestring, &minutes)) {
        return minutes;
    }
    return fallback;
}

static uint16_t read_clamped_u16(cJSON *obj, const char *key, uint16_t fallback,
                                 uint16_t lo, uint16_t hi) {
    cJSON *item = cJSON_GetObjectItem(obj, key);
    if (!cJSON_IsNumber(item)) return fallback;
    int value = item->valueint;
    if (value < (int)lo) value = (int)lo;
    if (value > (int)hi) value = (int)hi;
    return (uint16_t)value;
}

static bool read_bool(cJSON *obj, const char *key, bool fallback) {
    cJSON *item = cJSON_GetObjectItem(obj, key);
    if (cJSON_IsBool(item)) return cJSON_IsTrue(item);
    return fallback;
}

/**
 * Parses the policy object exactly as the Worker serialises it
 * (`AttendlyPolicySettings`). Unknown keys are ignored; missing keys keep the
 * sanitised defaults, so an older Worker cannot brick a newer board.
 */
static void parse_policy(cJSON *policy_json, hc_attendance_policy_t *out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));

    /* Defaults mirror DEFAULT_ATTENDLY_POLICY on the TypeScript side. */
    out->check_in_open_min = 0;
    out->check_in_close_min = 1439;
    out->work_start_min = 540;
    out->work_end_min = 1020;
    out->late_grace_min = 15;
    out->allow_late_check_in = true;
    out->allow_after_hours_check_in = false;
    out->check_out_open_min = 0;
    out->check_out_close_min = 1439;
    out->early_departure_grace_min = 0;
    out->allow_early_checkout = true;
    out->allow_late_checkout = true;
    out->min_checkout_interval_min = 0;
    out->scan_debounce_sec = 10;
    out->repeat_check_in_policy = HC_POLICY_REPEAT_IGNORE;
    out->allow_repeat_check_in_after_checkout = false;
    out->working_days_mask = 0x3E;
    out->enforce_working_days = false;
    out->rejected_scan_behavior = HC_POLICY_REJECT;
    out->attendance_mode = HC_POLICY_MODE_CHECK_IN_OUT;
    out->policy_version = 1;

    if (cJSON_IsObject(policy_json)) {
        out->check_in_open_min =
            read_hhmm(policy_json, "checkInOpenTime", out->check_in_open_min);
        out->check_in_close_min =
            read_hhmm(policy_json, "checkInCloseTime", out->check_in_close_min);
        out->work_start_min = read_hhmm(policy_json, "workStartTime", out->work_start_min);
        out->work_end_min = read_hhmm(policy_json, "workEndTime", out->work_end_min);
        out->check_out_open_min =
            read_hhmm(policy_json, "checkOutOpenTime", out->check_out_open_min);
        out->check_out_close_min =
            read_hhmm(policy_json, "checkOutCloseTime", out->check_out_close_min);
        out->late_grace_min = read_clamped_u16(policy_json, "lateGraceMinutes",
                                              out->late_grace_min, 0, 240);
        out->early_departure_grace_min = read_clamped_u16(
            policy_json, "earlyDepartureGraceMinutes", out->early_departure_grace_min, 0, 240);
        out->min_checkout_interval_min = read_clamped_u16(
            policy_json, "minCheckoutIntervalMinutes", out->min_checkout_interval_min, 0, 480);
        out->scan_debounce_sec = read_clamped_u16(policy_json, "scanDebounceSeconds",
                                                  out->scan_debounce_sec, 2, 300);
        out->allow_late_check_in =
            read_bool(policy_json, "allowLateCheckIn", out->allow_late_check_in);
        out->allow_after_hours_check_in = read_bool(policy_json, "allowAfterHoursCheckIn",
                                                    out->allow_after_hours_check_in);
        out->allow_early_checkout =
            read_bool(policy_json, "allowEarlyCheckout", out->allow_early_checkout);
        out->allow_late_checkout =
            read_bool(policy_json, "allowLateCheckout", out->allow_late_checkout);
        out->allow_repeat_check_in_after_checkout =
            read_bool(policy_json, "allowRepeatCheckInAfterCheckout",
                      out->allow_repeat_check_in_after_checkout);
        out->enforce_working_days =
            read_bool(policy_json, "enforceWorkingDays", out->enforce_working_days);

        cJSON *mode_j = cJSON_GetObjectItem(policy_json, "attendanceMode");
        if (cJSON_IsString(mode_j) && mode_j->valuestring &&
            strcmp(mode_j->valuestring, "check_in_only") == 0) {
            out->attendance_mode = HC_POLICY_MODE_CHECK_IN_ONLY;
        } else {
            out->attendance_mode = HC_POLICY_MODE_CHECK_IN_OUT;
        }

        cJSON *repeat_j = cJSON_GetObjectItem(policy_json, "repeatCheckInPolicy");
        if (cJSON_IsString(repeat_j) && repeat_j->valuestring) {
            if (strcmp(repeat_j->valuestring, "flag_duplicate") == 0) {
                out->repeat_check_in_policy = HC_POLICY_REPEAT_FLAG_DUPLICATE;
            } else if (strcmp(repeat_j->valuestring, "reject") == 0) {
                out->repeat_check_in_policy = HC_POLICY_REPEAT_REJECT;
            }
        }

        cJSON *rejected_j = cJSON_GetObjectItem(policy_json, "rejectedScanBehavior");
        if (cJSON_IsString(rejected_j) && rejected_j->valuestring &&
            strcmp(rejected_j->valuestring, "record_and_flag") == 0) {
            out->rejected_scan_behavior = HC_POLICY_RECORD_AND_FLAG;
        }

        cJSON *days_j = cJSON_GetObjectItem(policy_json, "workingDays");
        if (cJSON_IsArray(days_j)) {
            uint8_t mask = 0;
            cJSON *day = NULL;
            cJSON_ArrayForEach(day, days_j) {
                if (cJSON_IsNumber(day) && day->valueint >= 0 && day->valueint <= 6) {
                    mask |= (uint8_t)(1u << (uint8_t)day->valueint);
                }
            }
            if (mask != 0) out->working_days_mask = mask;
        }
    }

    /* policyVersion lives on the bootstrap root, not inside the policy object;
     * apply_bootstrap_json sets it after this returns. */
    hc_policy_sanitize(out);
}

/* Every `_locked` body below requires `hc_access_lock()` to be held already.
 *
 * The split exists because the loop's clock refresh holds the lock when it
 * restores the NVS cache, and `s_rt_mutex` is a plain FreeRTOS mutex (not
 * recursive), so calling the public wrapper from there self-deadlocks. */
static char *serialize_bootstrap_locked(void);
static bool restore_bootstrap_locked(const char *json);

/* Internal body: the caller must already hold `hc_access_lock()`. */
static bool apply_bootstrap_locked(const char *json, int64_t synced_at_unix,
                                  bool persist_to_nvs) {
    if (!json || strlen(json) == 0) return false;
    cJSON *root = cJSON_Parse(json);
    if (!root) return false;

    cJSON *policy_json = cJSON_GetObjectItem(root, "policy");
    cJSON *cards_json = cJSON_GetObjectItem(root, "authorizedCards");
    cJSON *version_j = cJSON_GetObjectItem(root, "policyVersion");
    cJSON *tz_j = cJSON_GetObjectItem(root, "timezone");

    if (!cJSON_IsObject(policy_json)) {
        cJSON_Delete(root);
        return false;
    }

    hc_attendance_policy_t policy;
    parse_policy(policy_json, &policy);
    if (cJSON_IsNumber(version_j) && version_j->valueint > 0) {
        policy.policy_version = (uint32_t)version_j->valueint;
    }

    /* Heap, not stack: 128 entries x 56 B = ~7 KiB, which overflows the main
     * task's 8 KiB stack during a boot-time NVS restore (the observed crash:
     * "Restored offline authorisation cache from flash" then a stack overflow
     * in task main). On allocation failure the previous cache is left intact
     * rather than replaced with an empty one. */
    hc_access_cached_card_t *cards =
        (hc_access_cached_card_t *)malloc(sizeof(hc_access_cached_card_t) *
                                          HC_ACCESS_MAX_CACHED_CARDS);
    if (!cards) {
        cJSON_Delete(root);
        ESP_LOGE(TAG,
                 "Offline cache apply: out of memory for the card buffer; "
                 "keeping the previously cached authorisation");
        return false;
    }
    memset(cards, 0, sizeof(hc_access_cached_card_t) * HC_ACCESS_MAX_CACHED_CARDS);
    uint32_t count = 0;
    if (cJSON_IsArray(cards_json)) {
        cJSON *card = NULL;
        cJSON_ArrayForEach(card, cards_json) {
            if (count >= HC_ACCESS_MAX_CACHED_CARDS) break;
            cJSON *uid_j = cJSON_GetObjectItem(card, "cardUid");
            if (!cJSON_IsString(uid_j) || !uid_j->valuestring) continue;
            hc_copy_str(cards[count].card_uid, sizeof(cards[count].card_uid),
                        uid_j->valuestring);
            cJSON *name_j = cJSON_GetObjectItem(card, "displayName");
            if (cJSON_IsString(name_j) && name_j->valuestring) {
                hc_copy_str(cards[count].display_name, sizeof(cards[count].display_name),
                            name_j->valuestring);
            }
            count++;
        }
    }

    uint32_t max_hours = 72;
    cJSON *max_j = cJSON_GetObjectItem(root, "maxOfflineAuthorizationHours");
    if (cJSON_IsNumber(max_j) && max_j->valueint > 0) {
        max_hours = (uint32_t)max_j->valueint;
    }

    hc_access_set_offline_cache(&s_rt, cards, count, synced_at_unix, policy.policy_version,
                                max_hours);
    free(cards); /* s_rt copied the entries; the temporary buffer is done. */
    s_rt.offline.policy = policy;
    if (cJSON_IsString(tz_j) && tz_j->valuestring) {
        hc_copy_str(s_rt.offline.timezone, sizeof(s_rt.offline.timezone), tz_j->valuestring);
    }
    const uint32_t cached_count = s_rt.offline.card_count;

    ESP_LOGI(TAG, "Offline cache updated: policy v%u, %u authorised card(s), window %u h",
             (unsigned)policy.policy_version, (unsigned)cached_count, (unsigned)max_hours);
    cJSON_Delete(root);

    /* Persisting is done here, still under the caller's lock, so a concurrent
     * bootstrap cannot overwrite the NVS copy between the in-RAM apply and the
     * flash write. */
    if (persist_to_nvs) {
        char *snapshot = serialize_bootstrap_locked();
        if (snapshot) {
            /* A persistence failure must be loud: the RAM cache is still valid,
             * so taps keep working, but the next reboot would come back with no
             * authorisation at all. */
            const esp_err_t save_err = hc_nvs_save_offline_cache(snapshot);
            if (save_err != ESP_OK) {
                ESP_LOGE(TAG,
                         "Offline cache could not be saved to NVS (%s); it will be lost on "
                         "the next reboot",
                         esp_err_to_name(save_err));
            }
            cJSON_free(snapshot);
        } else {
            ESP_LOGE(TAG, "Offline cache could not be serialised for NVS");
        }
    }
    return true;
}

bool hc_access_apply_bootstrap_json(const char *json, int64_t synced_at_unix) {
    if (!json || json[0] == '\0') return false;
    hc_access_lock();
    const bool ok = apply_bootstrap_locked(json, synced_at_unix, true);
    hc_access_unlock();
    return ok;
}

/**
 * Formats minutes-of-day as "HH:MM".
 *
 * The value is clamped to 0..1439 before it is split, which is what lets the
 * compiler prove a 6-byte destination is enough. `% 1440u / 60u` inside the
 * argument list does not: the compiler sees the modulo applied to an unbounded
 * unsigned and rejects the call under -Werror=format-truncation, so the bound has
 * to be a real variable rather than an expression.
 */
static void hc_policy_format_hhmm(unsigned minutes, char *out, size_t out_size) {
    const unsigned clamped = minutes % 1440u;
    snprintf(out, out_size, "%02u:%02u", clamped / 60u, clamped % 60u);
}

/* Internal body: the caller must already hold `hc_access_lock()`. */
static char *serialize_bootstrap_locked(void) {
    cJSON *root = cJSON_CreateObject();
    if (!root) return NULL;

    cJSON_AddNumberToObject(root, "schema", 1);
    cJSON_AddNumberToObject(root, "syncedAtUnix", (double)s_rt.offline.synced_at_unix);
    cJSON_AddNumberToObject(root, "policyVersion", (double)s_rt.offline.policy_version);
    cJSON_AddNumberToObject(root, "maxOfflineAuthorizationHours",
                            (double)s_rt.offline.max_offline_authorization_hours);
    cJSON_AddStringToObject(root, "timezone", s_rt.offline.timezone);

    cJSON *policy = cJSON_AddObjectToObject(root, "policy");
    if (policy) {
        const hc_attendance_policy_t *p = &s_rt.offline.policy;
        /* A minutes-of-day value is clamped to 0..1439 *before* splitting it into
         * hours and minutes, so each field is provably 0..23 / 0..59 and a 6-byte
         * "HH:MM" buffer is provably sufficient. Clamping inside the formatting
         * expression instead (`x % 1440u / 60u`) does not give the compiler that
         * bound, so it rejects the snprintf under -Werror=format-truncation. */
        char hhmm[6];
        hc_policy_format_hhmm(p->check_in_open_min, hhmm, sizeof(hhmm));
        cJSON_AddStringToObject(policy, "checkInOpenTime", hhmm);
        hc_policy_format_hhmm(p->check_in_close_min, hhmm, sizeof(hhmm));
        cJSON_AddStringToObject(policy, "checkInCloseTime", hhmm);
        hc_policy_format_hhmm(p->work_start_min, hhmm, sizeof(hhmm));
        cJSON_AddStringToObject(policy, "workStartTime", hhmm);
        hc_policy_format_hhmm(p->work_end_min, hhmm, sizeof(hhmm));
        cJSON_AddStringToObject(policy, "workEndTime", hhmm);
        hc_policy_format_hhmm(p->check_out_open_min, hhmm, sizeof(hhmm));
        cJSON_AddStringToObject(policy, "checkOutOpenTime", hhmm);
        hc_policy_format_hhmm(p->check_out_close_min, hhmm, sizeof(hhmm));
        cJSON_AddStringToObject(policy, "checkOutCloseTime", hhmm);
        cJSON_AddNumberToObject(policy, "lateGraceMinutes", p->late_grace_min);
        cJSON_AddNumberToObject(policy, "earlyDepartureGraceMinutes",
                                p->early_departure_grace_min);
        cJSON_AddNumberToObject(policy, "minCheckoutIntervalMinutes",
                                p->min_checkout_interval_min);
        cJSON_AddNumberToObject(policy, "scanDebounceSeconds", p->scan_debounce_sec);
        cJSON_AddBoolToObject(policy, "allowLateCheckIn", p->allow_late_check_in);
        cJSON_AddBoolToObject(policy, "allowAfterHoursCheckIn",
                              p->allow_after_hours_check_in);
        cJSON_AddBoolToObject(policy, "allowEarlyCheckout", p->allow_early_checkout);
        cJSON_AddBoolToObject(policy, "allowLateCheckout", p->allow_late_checkout);
        cJSON_AddBoolToObject(policy, "allowRepeatCheckInAfterCheckout",
                              p->allow_repeat_check_in_after_checkout);
        cJSON_AddBoolToObject(policy, "enforceWorkingDays", p->enforce_working_days);
        cJSON_AddStringToObject(policy, "attendanceMode",
                                p->attendance_mode == HC_POLICY_MODE_CHECK_IN_ONLY
                                    ? "check_in_only"
                                    : "check_in_out");
        cJSON_AddStringToObject(policy, "repeatCheckInPolicy",
                                p->repeat_check_in_policy == HC_POLICY_REPEAT_FLAG_DUPLICATE
                                    ? "flag_duplicate"
                                    : (p->repeat_check_in_policy == HC_POLICY_REPEAT_REJECT
                                           ? "reject"
                                           : "ignore"));
        cJSON_AddStringToObject(policy, "rejectedScanBehavior",
                                p->rejected_scan_behavior == HC_POLICY_RECORD_AND_FLAG
                                    ? "record_and_flag"
                                    : "reject");
        cJSON *days = cJSON_AddArrayToObject(policy, "workingDays");
        if (days) {
            for (int day = 0; day <= 6; day++) {
                if (p->working_days_mask & (1u << (uint8_t)day)) {
                    cJSON_AddItemToArray(days, cJSON_CreateNumber(day));
                }
            }
        }
    }

    cJSON *cards = cJSON_AddArrayToObject(root, "authorizedCards");
    if (cards) {
        for (uint32_t i = 0; i < s_rt.offline.card_count; i++) {
            cJSON *card = cJSON_CreateObject();
            if (!card) continue;
            cJSON_AddStringToObject(card, "cardUid", s_rt.offline.cards[i].card_uid);
            cJSON_AddStringToObject(card, "displayName", s_rt.offline.cards[i].display_name);
            cJSON_AddItemToArray(cards, card);
        }
    }
    char *json = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    return json;
}

char *hc_access_serialize_bootstrap_state(void) {
    hc_access_lock();
    char *json = serialize_bootstrap_locked();
    hc_access_unlock();
    return json;
}

/* Internal body: the caller must already hold `hc_access_lock()`. */
static bool restore_bootstrap_locked(const char *json) {
    /* Restoration is the same parse as a fresh bootstrap, with the stored sync
     * time as the reference instant so the freshness window keeps running from
     * the original sync rather than resetting on every boot. */
    if (!json || strlen(json) == 0) return false;
    cJSON *root = cJSON_Parse(json);
    if (!root) return false;
    cJSON *synced_j = cJSON_GetObjectItem(root, "syncedAtUnix");
    const int64_t synced_at =
        cJSON_IsNumber(synced_j) ? (int64_t)synced_j->valuedouble : 0;
    cJSON_Delete(root);
    /* Already holding the lock, and the state came *from* NVS: do not write it
     * straight back. */
    return apply_bootstrap_locked(json, synced_at, false);
}

bool hc_access_restore_bootstrap_state(const char *json) {
    hc_access_lock();
    const bool ok = restore_bootstrap_locked(json);
    hc_access_unlock();
    if (ok) {
        ESP_LOGI(TAG, "Restored offline authorisation cache from flash");
    }
    return ok;
}

bool hc_access_restore_bootstrap_state_locked(const char *json) {
    const bool ok = restore_bootstrap_locked(json);
    if (ok) {
        ESP_LOGI(TAG, "Restored offline authorisation cache from flash");
    }
    return ok;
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
        char ver_hex[5];
        snprintf(ver_hex, sizeof(ver_hex), "0x%02X", (unsigned)(ver & 0xFFu));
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
