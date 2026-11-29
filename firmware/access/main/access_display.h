#pragma once

#include <stdbool.h>
#include "access_logic.h"
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t hc_access_display_init(
    hc_access_display_type_t type,
    int sda_gpio,
    int scl_gpio
);
void hc_access_display_deinit(void);
bool hc_access_display_is_ready(void);
void hc_access_display_render_if_changed(const char *line1, const char *line2);

#ifdef __cplusplus
}
#endif
