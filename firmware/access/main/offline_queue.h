#pragma once

/**
 * HomecoreOS-Access offline attendance queue — hardware-free core.
 *
 * The reader must record a tap even when its uplink is down, and it must never
 * lose that record to a power cut, a reboot, or an OTA reflash. This module is
 * the part of that design which can be reasoned about (and unit-tested) without
 * an ESP32: a fixed-capacity append-only ring of fixed-size records over a
 * caller-supplied byte array, with an explicit commit point.
 *
 * Layout
 * ------
 *   region[0 .. region_size)     caller-owned flash window (see `hc_offline_log_attach`)
 *   record  = 88 bytes           `hc_offline_record_t`, 4-byte magic + CRC32
 *
 * The region is divided into fixed slots. A slot is *valid* when its magic and
 * CRC match, so a half-written record (power lost mid-`flash_write`) is simply
 * ignored on the next boot rather than being trusted. Writing always advances
 * to the next slot and only publishes the record by writing the magic last, so
 * there is no window in which a torn write can look complete.
 *
 * Ordering
 * --------
 * Records are handed out in strict sequence. The board marks a record
 * `synced` only after the Worker confirmed it (or confirmed it as an idempotent
 * replay), by writing a small tombstone over the sequence field and re-writing
 * the CRC. Nothing is ever erased before that confirmation, and an unsynced
 * record survives a reboot because the log is the flash itself.
 *
 * Capacity
 * --------
 * The queue never grows: when every slot is full of unsynced records the
 * oldest *unsynced* record is overwritten and the caller is told, in the
 * return code, that a record was dropped. That is the only data-loss path, and
 * it is loud (`HC_OFFLINE_APPEND_OVERWROTE_OLDEST`), counted, and surfaced on
 * the display and in the sync report. Silently failing to record is worse than
 * an explicit overflow, and unbounded growth would eventually corrupt the log.
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define HC_OFFLINE_RECORD_BYTES 88u
#define HC_OFFLINE_UID_MAX 20u
#define HC_OFFLINE_EVENT_ID_MAX 36u
#define HC_OFFLINE_RECORD_MAGIC 0x48434F51u /* "HCOQ" */
#define HC_OFFLINE_SYNCED_MARK 0x80000000u

/** Result of an append. */
typedef enum {
    HC_OFFLINE_APPEND_OK = 0,
    /** Stored, but every slot was taken so the oldest unsynced record was lost. */
    HC_OFFLINE_APPEND_OVERWROTE_OLDEST,
    /** The region is unusable (too small, unaligned, or not attached). */
    HC_OFFLINE_APPEND_NO_SPACE,
    HC_OFFLINE_APPEND_INVALID_ARG,
    /**
     * The record is in the RAM mirror but the flash write-back failed, so it
     * would not survive a reboot. Reported as a failure: the caller must never
     * claim persistence that did not happen.
     */
    HC_OFFLINE_APPEND_FLASH_ERROR,
} hc_offline_append_result_t;

/** One queued attendance tap. Deliberately fixed-size: no pointers, no JSON. */
typedef struct {
    /** Monotonic per-board sequence. 0 means "empty slot". */
    uint32_t sequence;
    /** Seconds since the Unix epoch as the board's clock reported them. */
    int64_t recorded_at_unix;
    /** True when the clock was trustworthy at capture time. */
    bool clock_trusted;
    /** True when the tap was captured while the uplink was down. */
    bool offline;
    /** Reserved for future flags; written as 0, ignored on read. */
    uint8_t flags;
    uint8_t reserved[5];
    /** Normalised UID, e.g. "04:A1:B2:C3", NUL padded. */
    char card_uid[HC_OFFLINE_UID_MAX];
    /** Client-generated event id, so a retried upload is idempotent. */
    char event_id[HC_OFFLINE_EVENT_ID_MAX];
    /** Policy version in force when the tap was judged. */
    uint32_t policy_version;
} hc_offline_record_t;

/** Aggregated view for the display and the bootstrap-ack payload. */
typedef struct {
    uint32_t capacity;
    uint32_t stored;
    uint32_t pending;
    uint32_t dropped;
    /** Sequence of the oldest pending record, 0 when the queue is empty. */
    uint32_t oldest_sequence;
    /** recorded_at of the oldest pending record, 0 when empty. */
    int64_t oldest_recorded_at_unix;
} hc_offline_log_stats_t;

typedef struct {
    uint8_t *region;
    size_t region_size;
    uint32_t capacity;
    uint32_t next_sequence;
    uint32_t head;
    uint32_t stats_cached;
    /** Durable count of records overwritten while unsynced (slot-0 header). */
    uint32_t dropped_total;
} hc_offline_log_t;

/**
 * Attaches the log to a flash window.
 *
 * Scans every slot once (cheap: a CRC over 88 bytes) so a reboot resumes with
 * the right head pointer. Returns false when the region is too small for even a
 * handful of records; the caller should then run without persistence and say so
 * rather than pretend.
 */
bool hc_offline_log_attach(hc_offline_log_t *log, uint8_t *region, size_t region_size);

/** Computes capacity for a region size (0 when the region cannot hold records). */
uint32_t hc_offline_log_capacity_for(size_t region_size);

/**
 * Appends a record. Fills in `sequence`; everything else is copied as given.
 *
 * `event_id` and `card_uid` must be non-empty; the function does not generate
 * them because the caller also sends them to the Worker and both sides must
 * agree on the exact bytes.
 */
hc_offline_append_result_t hc_offline_log_append(
    hc_offline_log_t *log, const hc_offline_record_t *record);

/**
 * Reads up to `max` pending records, oldest first.
 *
 * `out` must have room for `max` records. Returns how many were written; the
 * caller then uploads exactly those and marks them synced.
 */
uint32_t hc_offline_log_peek_pending(
    hc_offline_log_t *log, hc_offline_record_t *out, uint32_t max);

/** Looks up a pending record by its event id; false when not queued. */
bool hc_offline_log_find(const hc_offline_log_t *log, const char *event_id,
                         hc_offline_record_t *out);

/**
 * Marks one record synced and decrements `pending`.
 *
 * Only call this after the Worker answered with `accepted` or
 * `idempotentReplay`. Returns false when the record was already synced or no
 * longer present, which is not an error: it means another path got there first.
 */
bool hc_offline_log_mark_synced(hc_offline_log_t *log, const char *event_id);

/** Marks every record at or below `sequence` synced (used after a full batch). */
uint32_t hc_offline_log_mark_synced_through(hc_offline_log_t *log, uint32_t sequence);

/** Statistics for the display, the bootstrap ack, and the dashboard. */
hc_offline_log_stats_t hc_offline_log_stats(const hc_offline_log_t *log);

/**
 * True when the queue is at or above `threshold_percent` of capacity, so the
 * UI can warn before the first overwrite rather than after it.
 */
bool hc_offline_log_nearly_full(const hc_offline_log_t *log, uint32_t threshold_percent);

/** CRC32 (IEEE 802.3) over a byte range; exposed so tests can pin the value. */
uint32_t hc_offline_crc32(const uint8_t *data, size_t len);

#ifdef __cplusplus
}
#endif
