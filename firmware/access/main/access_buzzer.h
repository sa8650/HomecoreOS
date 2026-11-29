#pragma once

#include <stdbool.h>
#include "access_logic.h"
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t hc_access_buzzer_init(int buzzer_gpio);
void hc_access_buzzer_deinit(void);
bool hc_access_buzzer_is_ready(void);
void hc_access_buzzer_play(hc_buzzer_pattern_t pattern);

#ifdef __cplusplus
}
#endif
