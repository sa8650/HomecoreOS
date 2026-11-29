#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    int sck_gpio;
    int mosi_gpio;
    int miso_gpio;
    int cs_gpio;
    int rst_gpio;
} hc_rc522_pins_t;

esp_err_t hc_rc522_init(const hc_rc522_pins_t *pins, uint8_t *out_version_reg);
void hc_rc522_deinit(void);
bool hc_rc522_is_ready(void);
bool hc_rc522_self_test_version(uint8_t *out_version_reg);

/**
 * Non-blocking poll for an ISO14443A PICC in the RF field.
 * Supports 4-byte single-size UIDs (MIFARE Classic) and 7-byte double-size UIDs (NTAG/Ultralight).
 * Returns true only when a valid anticollision + BCC-verified UID was read.
 */
bool hc_rc522_poll_uid(uint8_t *out_uid, size_t out_cap, size_t *out_uid_len);

#ifdef __cplusplus
}
#endif
