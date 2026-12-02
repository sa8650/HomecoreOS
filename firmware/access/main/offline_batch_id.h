/**
 * RFC 4122 UUID v4 formatting shared by every HomecoreOS-Access board.
 *
 * The Worker validates `batchId` with `z.string().uuid()`, which requires the
 * canonical 8-4-4-4-12 layout (36 characters) with a version nibble of 1-8.
 * Generating anything else makes every offline-batch upload fail schema
 * validation with HTTP 400 while the queue silently keeps growing, so the
 * layout lives in one tested helper instead of an inline format string.
 */
#pragma once

#include <stdint.h>

/** Length of a formatted UUID v4 string including its NUL terminator. */
#define HC_UUID_V4_LEN 37u

/**
 * Formats 16 random bytes as a lowercase RFC 4122 UUID v4 string in the
 * canonical 8-4-4-4-12 layout:
 *
 *   - byte 6's high nibble is forced to 4 (version "random"),
 *   - byte 8's two high bits are forced to 10 (RFC 4122 variant),
 *   - every other bit keeps the caller's randomness (122 usable bits).
 *
 * `out` must have room for HC_UUID_V4_LEN bytes. `rnd` is read only; the
 * caller owns its entropy source (the firmware passes `esp_fill_random()`
 * output, the host test passes deterministic vectors) so the formatting and
 * bit-setting stay testable without ESP-IDF.
 */
void hc_format_uuid_v4(char out[HC_UUID_V4_LEN], const uint8_t rnd[16]);
