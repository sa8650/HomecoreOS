#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "access_logic.h"
#include "cJSON.h"
#include "esp_err.h"
#include "homecore_config.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Worst-case byte size of `hc_access_serialize_bootstrap_state()` output.
 *
 * Sized from the cache's own limits rather than guessed: a card entry is
 * `{"cardUid":"<31>","displayName":"<16>"},` = ~70 B, the policy block is a few
 * hundred, and cJSON adds separators. 128 cards therefore need ~9 KB, so the
 * restore buffer must be larger than the old 8 KB or a full cache would fail to
 * load and the board would come back "No Cache" after a reboot. Kept here so the
 * serializer and every restore buffer cannot drift apart.
 */
#define HC_OFFLINE_CACHE_JSON_MAX                                                  \
    (512 + (HC_ACCESS_MAX_CACHED_CARDS * 96) + 1024)

esp_err_t hc_access_bridge_init(uint32_t boot_session_id);
void hc_access_lock(void);
void hc_access_unlock(void);
hc_access_runtime_t *hc_access_runtime_ptr(void);

/**
 * Applies `GET /api/device/project/bootstrap` to the runtime: the cached
 * authorisation list and the attendance policy whose version the Worker is
 * currently on.
 *
 * Replaces the cache wholesale. Returns false on malformed JSON so the caller
 * can keep running on the previous snapshot rather than wiping a good cache
 * because one response was truncated.
 */
bool hc_access_apply_bootstrap_json(const char *json, int64_t synced_at_unix);

/**
 * Serialises the runtime's offline cache into NVS-ready JSON.
 *
 * NVS holds only this snapshot (policy + up to 128 short card entries), never
 * attendance records: `HC_OFFLINE_CACHE_JSON_MAX` is the hard ceiling and it is
 * written on sync rather than per tap, so it does not wear the namespace. NVS
 * strings are limited to 4000 B per blob, so the serializer is also checked
 * against that limit by `firmware/scripts/verify_access_firmware.py`.
 */
char *hc_access_serialize_bootstrap_state(void);

/** Restores the cache saved by `hc_access_serialize_bootstrap_state()`. */
bool hc_access_restore_bootstrap_state(const char *json);

/**
 * Same restoration, for a caller that already holds `hc_access_lock()`.
 *
 * `s_rt_mutex` is a plain (non-recursive) FreeRTOS mutex, so the access loop's
 * clock refresh must use this variant instead of the public one. Calling the
 * non-`_locked` version from inside a locked section deadlocks the reader.
 */
bool hc_access_restore_bootstrap_state_locked(const char *json);

bool hc_access_is_rc522_ready(void);
uint8_t hc_access_get_rc522_version(void);
void hc_access_run_hardware_self_test(cJSON *out_report);

#ifdef __cplusplus
}
#endif
