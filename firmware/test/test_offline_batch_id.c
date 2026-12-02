/**
 * Host test for the shared HomecoreOS-Access offline-batch UUID v4 helper.
 *
 * Build and run (no ESP-IDF required):
 *
 *   gcc -Wall -Wextra -Werror -std=c11 -I firmware/access/main \
 *       firmware/access/main/offline_batch_id.c firmware/test/test_offline_batch_id.c \
 *       -o /tmp/test_offline_batch_id && /tmp/test_offline_batch_id
 *
 * The Worker validates `batchId` with z.string().uuid(): canonical 8-4-4-4-12
 * layout, 36 characters, version nibble 1-8, RFC 4122 variant. The firmware
 * used to emit 8-8-4-4-12 (40 characters), which made every offline-batch
 * upload fail with HTTP 400 while the link was otherwise healthy — so this
 * test pins the layout, the version/variant bit rules, input immutability,
 * and uniqueness across a large sample.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "offline_batch_id.h"

static int g_failures = 0;

#define CHECK(cond)                                                              \
    do {                                                                         \
        if (!(cond)) {                                                           \
            printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);             \
            g_failures++;                                                        \
        }                                                                        \
    } while (0)

static int is_hex(char c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
}

/**
 * Mirrors the rules the Worker's z.string().uuid() + RFC 4122 v4 require:
 * 8-4-4-4-12 lowercase hex, version nibble [1-8], variant [89ab].
 */
static int is_canonical_uuid_v4(const char *s) {
    if (strlen(s) != 36u) return 0;
    static const size_t hyphens[] = {8, 13, 18, 23};
    for (size_t i = 0, h = 0; i < 36u; i++) {
        if (i == hyphens[h]) {
            if (s[i] != '-') return 0;
            if (++h < 4u) continue;
            continue;
        }
        if (!is_hex(s[i])) return 0;
    }
    /* version nibble (first char of group 3) and variant (first of group 4) */
    if (s[14] < '1' || s[14] > '8') return 0;
    if (s[19] != '8' && s[19] != '9' && s[19] != 'a' && s[19] != 'b') return 0;
    return 1;
}

/* Deterministic byte source so the vector below is reproducible everywhere. */
static void lcg_bytes(uint8_t *out, size_t n, uint32_t *state) {
    for (size_t i = 0; i < n; i++) {
        *state = (*state * 1664525u) + 1013904223u;
        out[i] = (uint8_t)((*state >> 16) & 0xFFu);
    }
}

static void test_known_vector(void) {
    const uint8_t rnd[16] = {0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
                             0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f};
    char out[HC_UUID_V4_LEN];
    memset(out, 0xAA, sizeof(out));

    hc_format_uuid_v4(out, rnd);

    /* Byte 6: 0x06 -> version 4 (0x46). Byte 8: 0x08 -> variant 10xx (0x88).
     * Last group is bytes 10..15 — six bytes, twelve hex characters. */
    CHECK(strcmp(out, "00010203-0405-4607-8809-0a0b0c0d0e0f") == 0);
    CHECK(strlen(out) == 36u);
    CHECK(is_canonical_uuid_v4(out));
}

static void test_layout_and_bits(void) {
    uint8_t rnd[16];
    uint32_t state = 0xC0FFEEu;
    char out[HC_UUID_V4_LEN];

    /* Extreme nibbles: force every bit the formatter must overwrite. */
    memset(rnd, 0xFF, sizeof(rnd));
    hc_format_uuid_v4(out, rnd);
    CHECK(out[14] == '4');       /* version forced to 4, not F */
    CHECK(out[19] == 'b');       /* variant forced to 10xx, not F */
    CHECK(is_canonical_uuid_v4(out));

    memset(rnd, 0x00, sizeof(rnd));
    hc_format_uuid_v4(out, rnd);
    CHECK(out[14] == '4');
    CHECK(out[19] == '8');
    CHECK(is_canonical_uuid_v4(out));

    for (int i = 0; i < 1000; i++) {
        lcg_bytes(rnd, sizeof(rnd), &state);
        hc_format_uuid_v4(out, rnd);
        CHECK(is_canonical_uuid_v4(out));
        CHECK(out[14] >= '1' && out[14] <= '8');
    }
}

static void test_input_not_modified(void) {
    uint8_t rnd[16];
    uint32_t state = 42u;
    uint8_t copy[16];
    char out[HC_UUID_V4_LEN];

    lcg_bytes(rnd, sizeof(rnd), &state);
    memcpy(copy, rnd, sizeof(rnd));
    hc_format_uuid_v4(out, rnd);
    CHECK(memcmp(rnd, copy, sizeof(rnd)) == 0);
}

static void test_unique_batch_ids(void) {
    enum { SAMPLES = 4096 };
    uint8_t rnd[16];
    uint32_t state = 0x5EEDu;
    char (*ids)[HC_UUID_V4_LEN] = malloc((size_t)SAMPLES * sizeof(*ids));
    CHECK(ids != NULL);
    if (!ids) return;

    int duplicates = 0;
    for (int i = 0; i < SAMPLES; i++) {
        lcg_bytes(rnd, sizeof(rnd), &state);
        hc_format_uuid_v4(ids[i], rnd);
        CHECK(is_canonical_uuid_v4(ids[i]));
        for (int j = 0; j < i; j++) {
            if (strcmp(ids[i], ids[j]) == 0) {
                duplicates++;
                break;
            }
        }
    }
    CHECK(duplicates == 0);

    /* Layout regression guard: never the legacy 40-character 8-8-4-4-12 form. */
    for (int i = 0; i < SAMPLES; i++) {
        CHECK(strlen(ids[i]) == 36u);
    }
    free(ids);
    printf("  generated %d unique canonical UUID v4 batch ids\n", SAMPLES);
}

int main(void) {
    test_known_vector();
    test_layout_and_bits();
    test_input_not_modified();
    test_unique_batch_ids();

    if (g_failures != 0) {
        printf("test_offline_batch_id FAILED (%d check(s))\n", g_failures);
        return 1;
    }
    printf("test_offline_batch_id OK (canonical 8-4-4-4-12 v4, version+variant bits, "
           "4096 unique ids)\n");
    return 0;
}
