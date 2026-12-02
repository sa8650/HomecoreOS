#include "offline_batch_id.h"

#include <stdio.h>
#include <string.h>

void hc_format_uuid_v4(char out[HC_UUID_V4_LEN], const uint8_t rnd[16]) {
    uint8_t id[16];
    memcpy(id, rnd, sizeof(id));

    /* RFC 4122 §4.4 variant/version bits; every other bit stays random. */
    id[6] = (uint8_t)((id[6] & 0x0Fu) | 0x40u); /* version 4 */
    id[8] = (uint8_t)((id[8] & 0x3Fu) | 0x80u); /* variant 10xx */

    /* 8-4-4-4-12 = 36 characters + NUL = HC_UUID_V4_LEN. The explicit
     * (unsigned) casts keep -Wformat clean under -Werror on every target. */
    snprintf(out, HC_UUID_V4_LEN,
             "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
             (unsigned)id[0], (unsigned)id[1], (unsigned)id[2], (unsigned)id[3],
             (unsigned)id[4], (unsigned)id[5], (unsigned)id[6], (unsigned)id[7],
             (unsigned)id[8], (unsigned)id[9], (unsigned)id[10], (unsigned)id[11],
             (unsigned)id[12], (unsigned)id[13], (unsigned)id[14], (unsigned)id[15]);
}
