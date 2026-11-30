#pragma once

/**
 * HomecoreOS-Access offline queue, flash-backed shim.
 *
 * Binds the hardware-free log in `offline_queue.h` to the dedicated `attendq`
 * data partition declared in `firmware/partitions/partitions_*.csv`. The
 * partition is a raw region, not a filesystem: nothing here depends on SPIFFS,
 * LittleFS or FAT, so a corrupt filesystem cannot cost us queued attendance.
 *
 * The partition is placed *after* both OTA slots in every table, so upgrading
 * either slot leaves the queue untouched and a reboot during an OTA resumes with
 * the same pending records.
 *
 * All functions are safe to call before `hc_offline_flash_init()`: an
 * uninitialised store answers `available == false` and the caller falls back to
 * online-only behaviour, which is exactly the contract the display and the
 * sync report rely on.
 */
#include <stdbool.h>
#include <stdint.h>

#include "offline_queue.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    /** False when the `attendq` partition is missing or too small. */
    bool available;
    /** Bytes of the partition actually usable as queue slots. */
    uint32_t region_bytes;
    /** Records the partition can hold. */
    uint32_t capacity;
    /** Human-readable reason when `available` is false; "" otherwise. */
    const char *unavailable_reason;
} hc_offline_flash_info_t;

/**
 * Locates the `attendq` partition, maps it, and attaches the log.
 *
 * Safe to call more than once (the shim is idempotent). Returns false when the
 * board's partition table has no `attendq`: a board flashed with an older table
 * keeps working, it just cannot queue while offline, and `hc_offline_flash_info`
 * says so instead of pretending.
 */
bool hc_offline_flash_init(void);

/** Static description of the queue storage for this board. */
hc_offline_flash_info_t hc_offline_flash_info(void);

/** The attached log, or NULL when the partition is unavailable. */
hc_offline_log_t *hc_offline_flash_log(void);

/**
 * Queue a tap.
 *
 * `recorded_at_unix` is whatever the board's clock said; `clock_trusted` records
 * whether that clock had been verified by the Worker. A tap captured with an
 * untrusted clock is still stored (losing the tap is worse) and the Worker marks
 * it for review instead of inventing a time.
 */
hc_offline_append_result_t hc_offline_flash_enqueue(const char *event_id,
                                                    const char *card_uid,
                                                    int64_t recorded_at_unix,
                                                    bool clock_trusted,
                                                    uint32_t policy_version);

/** Pending/stored/dropped counters; all zero when the partition is unavailable. */
hc_offline_log_stats_t hc_offline_flash_stats(void);

/** True when a queued record with this event id already exists (dup guard). */
bool hc_offline_flash_contains(const char *event_id);

/**
 * Reads up to `max` pending records, oldest first, into `out`.
 *
 * Returns the count written. The caller uploads exactly these and then calls
 * `hc_offline_flash_mark_synced()` for each one the Worker accepted.
 */
uint32_t hc_offline_flash_peek(hc_offline_record_t *out, uint32_t max);

/**
 * Marks one record synced.
 *
 * Only call this after the Worker answered `accepted: true` or
 * `idempotentReplay: true`. A record the Worker rejected permanently is marked
 * synced too: it has been durably recorded server-side as a rejection, so
 * retrying it forever would be wrong.
 */
bool hc_offline_flash_mark_synced(const char *event_id);

/** True when the queue is at/above `threshold_percent` of capacity. */
bool hc_offline_flash_nearly_full(uint32_t threshold_percent);

#ifdef __cplusplus
}
#endif
