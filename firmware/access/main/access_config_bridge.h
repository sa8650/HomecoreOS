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

esp_err_t hc_access_bridge_init(uint32_t boot_session_id);
void hc_access_lock(void);
void hc_access_unlock(void);
hc_access_runtime_t *hc_access_runtime_ptr(void);

bool hc_access_is_rc522_ready(void);
uint8_t hc_access_get_rc522_version(void);
void hc_access_run_hardware_self_test(cJSON *out_report);

#ifdef __cplusplus
}
#endif
