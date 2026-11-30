/**
 * Host test for the HomecoreOS-Access offline attendance queue.
 *
 * Build and run (no ESP-IDF required):
 *
 *   gcc -Wall -Wextra -Werror -std=c11 -I firmware/access/main \
 *       firmware/access/main/offline_queue.c firmware/test/test_offline_queue.c \
 *       -o /tmp/test_offline_queue && /tmp/test_offline_queue
 *
 * The interesting cases are the ones that would be impossible to exercise by
 * hand on a board: a torn write, a power cut mid-append, a reboot that has to
 * resume from flash, and a full queue.
 */
#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "offline_queue.h"

/* 10 slots: slot 0 is the durable header, 1 is held spare, 8 are usable. */
#define REGION_BYTES (HC_OFFLINE_RECORD_BYTES * 10u)
#define CAPACITY 8u

static uint8_t g_region[REGION_BYTES];
static hc_offline_log_t g_log;

static int g_failures = 0;

#define CHECK(cond)                                                                    \
    do {                                                                               \
        if (!(cond)) {                                                                 \
            printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                   \
            g_failures++;                                                              \
        }                                                                              \
    } while (0)

static void make_record(hc_offline_record_t *r, const char *event_id, const char *uid,
                       uint32_t sequence_hint) {
    memset(r, 0, sizeof(*r));
    strncpy(r->event_id, event_id, HC_OFFLINE_EVENT_ID_MAX - 1u);
    strncpy(r->card_uid, uid, HC_OFFLINE_UID_MAX - 1u);
    r->recorded_at_unix = 1767225600 + (int64_t)sequence_hint; /* 2026-01-01 */
    r->clock_trusted = true;
    r->offline = true;
    r->policy_version = 3;
}

static void reset_region(void) {
    /* 0xFF is what erased flash looks like; the log must treat it as empty. */
    memset(g_region, 0xFF, sizeof(g_region));
    CHECK(hc_offline_log_attach(&g_log, g_region, sizeof(g_region)));
}

static void test_attach_empty(void) {
    printf("attach_empty\n");
    reset_region();
    const hc_offline_log_stats_t stats = hc_offline_log_stats(&g_log);
    CHECK(stats.capacity == CAPACITY);
    CHECK(stats.pending == 0u);
    CHECK(stats.stored == 0u);
    CHECK(stats.dropped == 0u);
    CHECK(stats.oldest_sequence == 0u);
}

static void test_append_and_peek_ordered(void) {
    printf("append_and_peek_ordered\n");
    reset_region();

    hc_offline_record_t r;
    make_record(&r, "evt-1", "04:A1:B2:C3", 1);
    CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OK);
    make_record(&r, "evt-2", "04:A1:B2:C4", 2);
    CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OK);
    make_record(&r, "evt-3", "04:A1:B2:C5", 3);
    CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OK);

    hc_offline_record_t out[8];
    const uint32_t n = hc_offline_log_peek_pending(&g_log, out, 8);
    CHECK(n == 3u);
    CHECK(strcmp(out[0].event_id, "evt-1") == 0);
    CHECK(strcmp(out[1].event_id, "evt-2") == 0);
    CHECK(strcmp(out[2].event_id, "evt-3") == 0);
    CHECK(out[0].sequence < out[1].sequence);
    CHECK(out[1].sequence < out[2].sequence);
    CHECK(strcmp(out[0].card_uid, "04:A1:B2:C3") == 0);
    CHECK(out[0].recorded_at_unix == 1767225600 + 1);
    CHECK(out[0].clock_trusted);
    CHECK(out[0].offline);
    CHECK(out[0].policy_version == 3u);

    const hc_offline_log_stats_t stats = hc_offline_log_stats(&g_log);
    CHECK(stats.pending == 3u);
    CHECK(stats.stored == 3u);
    CHECK(stats.oldest_sequence == out[0].sequence);
}

static void test_reboot_resumes(void) {
    printf("reboot_resumes\n");
    reset_region();
    hc_offline_record_t r;
    for (int i = 1; i <= 3; i++) {
        char id[16];
        snprintf(id, sizeof(id), "boot-%d", i);
        make_record(&r, id, "04:A1:B2:C3", (uint32_t)i);
        CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OK);
    }
    const uint32_t last_seq = g_log.next_sequence - 1u;

    /* Power cut: re-attach without touching the region. */
    hc_offline_log_t rebooted;
    CHECK(hc_offline_log_attach(&rebooted, g_region, sizeof(g_region)));
    const hc_offline_log_stats_t stats = hc_offline_log_stats(&rebooted);
    CHECK(stats.pending == 3u);
    CHECK(stats.stored == 3u);
    /* Sequence numbers must keep climbing across the reboot, or the Worker
     * cannot tell which of two taps came first. */
    CHECK(rebooted.next_sequence > last_seq);

    make_record(&r, "boot-4", "04:A1:B2:C3", 4);
    CHECK(hc_offline_log_append(&rebooted, &r) == HC_OFFLINE_APPEND_OK);
    CHECK(hc_offline_log_stats(&rebooted).pending == 4u);

    hc_offline_record_t out[8];
    const uint32_t n = hc_offline_log_peek_pending(&rebooted, out, 8);
    CHECK(n == 4u);
    CHECK(strcmp(out[3].event_id, "boot-4") == 0);
}

static void test_torn_write_is_ignored(void) {
    printf("torn_write_is_ignored\n");
    reset_region();
    hc_offline_record_t r;
    make_record(&r, "torn-1", "04:A1:B2:C3", 1);
    CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OK);
    make_record(&r, "torn-2", "04:A1:B2:C4", 2);
    CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OK);

    /* Simulate the power failing after the payload but before the magic/Crc of
     * the third record were committed: zero the magic of record slot 2 (slot 3
     * of the region, because slot 0 is the header), which is what the write
     * ordering guarantees is written last. */
    memset(g_region + 3u * HC_OFFLINE_RECORD_BYTES, 0x00, 8);

    hc_offline_log_t rebooted;
    CHECK(hc_offline_log_attach(&rebooted, g_region, sizeof(g_region)));
    const hc_offline_log_stats_t stats = hc_offline_log_stats(&rebooted);
    CHECK(stats.pending == 2u);

    /* And the torn slot is reusable rather than poisoning the queue. */
    make_record(&r, "after-torn", "04:A1:B2:C5", 3);
    CHECK(hc_offline_log_append(&rebooted, &r) == HC_OFFLINE_APPEND_OK);
    hc_offline_record_t out[8];
    const uint32_t n = hc_offline_log_peek_pending(&rebooted, out, 8);
    CHECK(n == 3u);
    CHECK(strcmp(out[2].event_id, "after-torn") == 0);
}

static void test_mark_synced_only_after_confirmation(void) {
    printf("mark_synced_only_after_confirmation\n");
    reset_region();
    hc_offline_record_t r;
    for (int i = 1; i <= 3; i++) {
        char id[16];
        snprintf(id, sizeof(id), "sync-%d", i);
        make_record(&r, id, "04:A1:B2:C3", (uint32_t)i);
        CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OK);
    }

    /* A record that has not been confirmed stays pending. */
    hc_offline_record_t found;
    CHECK(hc_offline_log_find(&g_log, "sync-2", &found));
    CHECK(strcmp(found.event_id, "sync-2") == 0);

    CHECK(hc_offline_log_mark_synced(&g_log, "sync-1"));
    CHECK(hc_offline_log_stats(&g_log).pending == 2u);
    CHECK(hc_offline_log_stats(&g_log).stored == 3u);

    /* Marking twice is not an error, just a no-op. */
    CHECK(!hc_offline_log_mark_synced(&g_log, "sync-1"));
    CHECK(hc_offline_log_stats(&g_log).pending == 2u);

    /* The synced record must not come back after a reboot. */
    hc_offline_log_t rebooted;
    CHECK(hc_offline_log_attach(&rebooted, g_region, sizeof(g_region)));
    CHECK(hc_offline_log_stats(&rebooted).pending == 2u);

    hc_offline_record_t out[8];
    const uint32_t n = hc_offline_log_peek_pending(&rebooted, out, 8);
    CHECK(n == 2u);
    CHECK(strcmp(out[0].event_id, "sync-2") == 0);
    CHECK(strcmp(out[1].event_id, "sync-3") == 0);

    /* mark_synced_through retires everything up to a sequence in one pass. */
    const uint32_t marked = hc_offline_log_mark_synced_through(&rebooted, out[1].sequence);
    CHECK(marked == 2u);
    CHECK(hc_offline_log_stats(&rebooted).pending == 0u);
}

static void test_full_queue_reports_overflow(void) {
    printf("full_queue_reports_overflow\n");
    reset_region();
    hc_offline_record_t r;
    for (uint32_t i = 1; i <= CAPACITY; i++) {
        char id[16];
        snprintf(id, sizeof(id), "full-%u", i);
        make_record(&r, id, "04:A1:B2:C3", i);
        CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OK);
    }
    const hc_offline_log_stats_t full = hc_offline_log_stats(&g_log);
    CHECK(full.pending == CAPACITY);
    CHECK(hc_offline_log_nearly_full(&g_log, 100u));

    /* One more: the oldest unsynced record is replaced and the caller is told. */
    make_record(&r, "overflow", "04:A1:B2:C3", 100);
    CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OVERWROTE_OLDEST);

    const hc_offline_log_stats_t after = hc_offline_log_stats(&g_log);
    CHECK(after.pending == CAPACITY);
    CHECK(after.dropped == 1u);

    /* The newest record survived; the oldest is the one that was replaced. */
    hc_offline_record_t out[CAPACITY];
    const uint32_t n = hc_offline_log_peek_pending(&g_log, out, CAPACITY);
    CHECK(n == CAPACITY);
    CHECK(strcmp(out[CAPACITY - 1u].event_id, "overflow") == 0);
    CHECK(strcmp(out[0].event_id, "full-1") != 0);

    /* Freeing space by confirming records must make the queue usable again. */
    for (uint32_t i = 0; i < CAPACITY; i++) {
        if (out[i].event_id[0]) {
            hc_offline_log_mark_synced(&g_log, out[i].event_id);
        }
    }
    CHECK(hc_offline_log_stats(&g_log).pending == 0u);
    make_record(&r, "after-full", "04:A1:B2:C3", 200);
    CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OK);
}

static void test_rejects_bad_input(void) {
    printf("rejects_bad_input\n");
    reset_region();
    hc_offline_record_t r;
    make_record(&r, "", "04:A1:B2:C3", 1);
    CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_INVALID_ARG);
    make_record(&r, "no-uid", "", 1);
    CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_INVALID_ARG);

    /* A region that cannot hold at least two records is not persisted to. */
    hc_offline_log_t tiny;
    uint8_t bytes[HC_OFFLINE_RECORD_BYTES];
    CHECK(!hc_offline_log_attach(&tiny, bytes, sizeof(bytes)));
    CHECK(!hc_offline_log_attach(NULL, g_region, sizeof(g_region)));
    CHECK(hc_offline_log_capacity_for(sizeof(g_region)) == CAPACITY);
}

static void test_crc32_reference(void) {
    printf("crc32_reference\n");
    /* The canonical check value for "123456789" proves the polynomial and the
     * bit ordering, so a change here would invalidate every stored record. */
    CHECK(hc_offline_crc32((const uint8_t *)"123456789", 9) == 0xCBF43926u);
    CHECK(hc_offline_crc32(NULL, 0) == 0u);
}

static void test_uid_and_id_are_terminated(void) {
    printf("uid_and_id_are_terminated\n");
    reset_region();
    hc_offline_record_t r;
    memset(&r, 0, sizeof(r));
    /* Exactly at the limit: the encoder must NUL-terminate the stored copy. */
    memset(r.event_id, 'E', HC_OFFLINE_EVENT_ID_MAX);
    memset(r.card_uid, 'A', HC_OFFLINE_UID_MAX);
    CHECK(hc_offline_log_append(&g_log, &r) == HC_OFFLINE_APPEND_OK);

    hc_offline_record_t out[1];
    CHECK(hc_offline_log_peek_pending(&g_log, out, 1) == 1u);
    CHECK(strlen(out[0].event_id) == HC_OFFLINE_EVENT_ID_MAX - 1u);
    CHECK(strlen(out[0].card_uid) == HC_OFFLINE_UID_MAX - 1u);
}

int main(void) {
    test_attach_empty();
    test_append_and_peek_ordered();
    test_reboot_resumes();
    test_torn_write_is_ignored();
    test_mark_synced_only_after_confirmation();
    test_full_queue_reports_overflow();
    test_rejects_bad_input();
    test_crc32_reference();
    test_uid_and_id_are_terminated();

    if (g_failures != 0) {
        printf("test_offline_queue FAILED (%d check%s)\n", g_failures,
               g_failures == 1 ? "" : "s");
        return 1;
    }
    printf("test_offline_queue OK (capacity %u records over %u bytes)\n", CAPACITY,
           (unsigned)REGION_BYTES);
    return 0;
}
