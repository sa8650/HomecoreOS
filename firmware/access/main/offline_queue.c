/**
 * HomecoreOS-Access offline attendance queue — implementation.
 *
 * See offline_queue.h for the on-flash layout and the durability argument. This
 * file deliberately contains no ESP-IDF calls: the ESP32 shim
 * (`offline_queue_flash.c`) maps this log onto the `attendq` data partition and
 * the host test (`firmware/test/test_offline_queue.c`) runs it over a plain byte
 * array, so the durability logic can be exercised without hardware.
 */
#include "offline_queue.h"

#include <string.h>

/* --- Header slot ---------------------------------------------------------- *
 *
 * Slot 0 of the region is not a record: it carries the durable count of records
 * that were ever overwritten while unsynced. Keeping it out of band means the
 * "N taps were lost" number survives a reboot, and a board that quietly dropped
 * records cannot look healthy after a power cycle.
 *
 * Its layout reuses the record shape: MAGIC = HCOH, CRC as usual, and the
 * dropped count in the policy field's place.
 */
#define HEADER_MAGIC 0x48434F48u /* "HCOH" */

/* Offsets inside a slot. The magic is written last, which is the commit point. */
#define OFF_MAGIC 0u
#define OFF_CRC 4u
#define OFF_SEQ 8u
#define OFF_AT 12u
#define OFF_FLAGS 20u
#define OFF_UID 28u
#define OFF_EVENT_ID 48u
#define OFF_POLICY 84u
#define OFF_HEADER_DROPPED OFF_POLICY

#define FLAG_CLOCK_TRUSTED 0x01u
#define FLAG_OFFLINE 0x02u

_Static_assert(sizeof(hc_offline_record_t) > 0, "record type must exist");
_Static_assert(HC_OFFLINE_RECORD_BYTES >= OFF_POLICY + 4u, "slot must hold the policy field");
_Static_assert(HC_OFFLINE_RECORD_BYTES % 4u == 0u, "slots must stay 4-byte aligned");

uint32_t hc_offline_crc32(const uint8_t *data, size_t len) {
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int bit = 0; bit < 8; bit++) {
            const uint32_t mask = (uint32_t)(-(int32_t)(crc & 1u));
            crc = (crc >> 1) ^ (0xEDB88320u & mask);
        }
    }
    return ~crc;
}

/* --- little-endian field access (the ESP32 is little-endian; so are the CI
 *     runners, and being explicit keeps the format stable regardless) ------- */

static void put_u32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

static uint32_t get_u32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

/* --- slot addressing ------------------------------------------------------ *
 *
 * Slot 0 is the header; records live from slot 1 onwards, so the address of
 * record N is region + (N + 1) * HC_OFFLINE_RECORD_BYTES.
 */

static uint8_t *record_slot(hc_offline_log_t *log, uint32_t index) {
    return log->region + (size_t)(index + 1u) * HC_OFFLINE_RECORD_BYTES;
}

static const uint8_t *record_slot_c(const hc_offline_log_t *log, uint32_t index) {
    return log->region + (size_t)(index + 1u) * HC_OFFLINE_RECORD_BYTES;
}

static void put_u64(uint8_t *p, uint64_t v) {
    for (int i = 0; i < 8; i++) {
        p[i] = (uint8_t)((v >> (8 * i)) & 0xFFu);
    }
}

static uint64_t get_u64(const uint8_t *p) {
    uint64_t v = 0;
    for (int i = 7; i >= 0; i--) {
        v = (v << 8) | (uint64_t)p[i];
    }
    return v;
}

static uint8_t *slot_ptr(hc_offline_log_t *log, uint32_t index) {
    return record_slot(log, index);
}

static const uint8_t *slot_cptr(const hc_offline_log_t *log, uint32_t index) {
    return record_slot_c(log, index);
}

/**
 * CRC over the whole slot with the CRC field itself masked to zero.
 *
 * A single pass over a copy is used rather than chaining two ranges, because
 * CRC32 cannot simply be concatenated: 88 bytes is cheap and the clarity is
 * worth more than the cycles.
 */
static uint32_t slot_crc(const uint8_t *slot) {
    uint8_t buf[HC_OFFLINE_RECORD_BYTES];
    memcpy(buf, slot, HC_OFFLINE_RECORD_BYTES);
    memset(buf + OFF_CRC, 0, 4);
    return hc_offline_crc32(buf, HC_OFFLINE_RECORD_BYTES);
}

static bool slot_valid(const uint8_t *slot) {
    if (get_u32(slot + OFF_MAGIC) != HC_OFFLINE_RECORD_MAGIC) {
        return false;
    }
    return get_u32(slot + OFF_CRC) == slot_crc(slot);
}

static bool slot_sequence(const uint8_t *slot, uint32_t *out) {
    if (!slot_valid(slot)) {
        return false;
    }
    *out = get_u32(slot + OFF_SEQ) & ~HC_OFFLINE_SYNCED_MARK;
    return *out != 0u;
}

static bool slot_synced(const uint8_t *slot) {
    return (get_u32(slot + OFF_SEQ) & HC_OFFLINE_SYNCED_MARK) != 0u;
}

static void decode_record(const uint8_t *slot, hc_offline_record_t *out) {
    memset(out, 0, sizeof(*out));
    out->sequence = get_u32(slot + OFF_SEQ) & ~HC_OFFLINE_SYNCED_MARK;
    out->recorded_at_unix = (int64_t)get_u64(slot + OFF_AT);
    const uint8_t flags = slot[OFF_FLAGS];
    out->clock_trusted = (flags & FLAG_CLOCK_TRUSTED) != 0u;
    out->offline = (flags & FLAG_OFFLINE) != 0u;
    out->flags = flags;
    memcpy(out->card_uid, slot + OFF_UID, HC_OFFLINE_UID_MAX);
    out->card_uid[HC_OFFLINE_UID_MAX - 1] = '\0';
    memcpy(out->event_id, slot + OFF_EVENT_ID, HC_OFFLINE_EVENT_ID_MAX);
    out->event_id[HC_OFFLINE_EVENT_ID_MAX - 1] = '\0';
    out->policy_version = get_u32(slot + OFF_POLICY);
}

static void encode_record(const uint8_t *slot_template, hc_offline_record_t *record,
                          uint8_t *out) {
    /* The slot template is the existing slot, so a record that is being marked
     * synced keeps its payload and only changes the sequence flags. */
    if (slot_template) {
        memcpy(out, slot_template, HC_OFFLINE_RECORD_BYTES);
    } else {
        memset(out, 0, HC_OFFLINE_RECORD_BYTES);
    }

    put_u32(out + OFF_SEQ, record->sequence);
    put_u64(out + OFF_AT, (uint64_t)record->recorded_at_unix);
    out[OFF_FLAGS] = (uint8_t)((record->clock_trusted ? FLAG_CLOCK_TRUSTED : 0u) |
                               (record->offline ? FLAG_OFFLINE : 0u));
    memset(out + OFF_FLAGS + 1, 0, OFF_UID - (OFF_FLAGS + 1));
    memset(out + OFF_UID, 0, HC_OFFLINE_UID_MAX);
    strncpy((char *)(out + OFF_UID), record->card_uid, HC_OFFLINE_UID_MAX - 1u);
    memset(out + OFF_EVENT_ID, 0, HC_OFFLINE_EVENT_ID_MAX);
    strncpy((char *)(out + OFF_EVENT_ID), record->event_id, HC_OFFLINE_EVENT_ID_MAX - 1u);
    put_u32(out + OFF_POLICY, record->policy_version);

    /* Everything the CRC covers - including the magic - must be final before
     * the CRC is computed. The magic is therefore written here and only then is
     * the CRC itself stored; on a real flash write the magic goes last, which is
     * what makes a torn write recoverable. */
    put_u32(out + OFF_MAGIC, HC_OFFLINE_RECORD_MAGIC);
    memset(out + OFF_CRC, 0, 4);
    put_u32(out + OFF_CRC, hc_offline_crc32(out, HC_OFFLINE_RECORD_BYTES));
}

/** Rewrites a slot with the synced/dropped flag set. */
static bool mark_slot(uint8_t *slot, uint32_t flag) {
    const uint32_t seq = get_u32(slot + OFF_SEQ);
    if ((seq & flag) != 0u) {
        return false;
    }
    const uint32_t new_seq = seq | flag;
    put_u32(slot + OFF_SEQ, new_seq);
    put_u32(slot + OFF_CRC, 0u);
    put_u32(slot + OFF_CRC, slot_crc(slot));
    return true;
}

uint32_t hc_offline_log_capacity_for(size_t region_size) {
    const uint32_t slots = (uint32_t)(region_size / HC_OFFLINE_RECORD_BYTES);
    /* Slot 0 is the header and one further slot is kept spare, so an append
     * never has to occupy the slot it is about to read from. That keeps the
     * ring single-writer without a lock. */
    return slots < 3u ? 0u : slots - 2u;
}

/* --- header helpers ------------------------------------------------------- */

static void write_header(hc_offline_log_t *log, uint32_t dropped) {
    uint8_t *slot = log->region;
    memset(slot, 0, HC_OFFLINE_RECORD_BYTES);
    put_u32(slot + OFF_HEADER_DROPPED, dropped);
    put_u32(slot + OFF_MAGIC, HEADER_MAGIC);
    memset(slot + OFF_CRC, 0, 4);
    put_u32(slot + OFF_CRC, hc_offline_crc32(slot, HC_OFFLINE_RECORD_BYTES));
}

static uint32_t read_header_dropped(const hc_offline_log_t *log) {
    const uint8_t *slot = log->region;
    if (get_u32(slot + OFF_MAGIC) != HEADER_MAGIC) {
        return 0u;
    }
    uint8_t buf[HC_OFFLINE_RECORD_BYTES];
    memcpy(buf, slot, HC_OFFLINE_RECORD_BYTES);
    const uint32_t stored = get_u32(buf + OFF_CRC);
    memset(buf + OFF_CRC, 0, 4);
    if (stored != hc_offline_crc32(buf, HC_OFFLINE_RECORD_BYTES)) {
        return 0u;
    }
    return get_u32(slot + OFF_HEADER_DROPPED);
}


bool hc_offline_log_attach(hc_offline_log_t *log, uint8_t *region, size_t region_size) {
    if (!log) {
        return false;
    }
    memset(log, 0, sizeof(*log));
    if (!region) {
        return false;
    }
    const uint32_t capacity = hc_offline_log_capacity_for(region_size);
    if (capacity < 2u) {
        return false;
    }

    log->region = region;
    log->region_size = region_size;
    log->capacity = capacity;

    uint32_t max_sequence = 0u;
    uint32_t head = 0u;
    for (uint32_t i = 0; i < capacity; i++) {
        uint32_t seq = 0u;
        if (slot_sequence(slot_cptr(log, i), &seq) && seq > max_sequence) {
            max_sequence = seq;
            head = (i + 1u) % capacity;
        }
    }
    log->next_sequence = max_sequence + 1u;
    if (log->next_sequence == 0u) {
        log->next_sequence = 1u;
    }
    log->head = head;
    log->stats_cached = 0u;

    /* A brand-new or wiped region gets a valid header now, so the first overflow
     * can record its count instead of silently starting from zero every boot. */
    if (get_u32(log->region + OFF_MAGIC) == HEADER_MAGIC) {
        log->dropped_total = read_header_dropped(log);
    } else {
        log->dropped_total = 0u;
        write_header(log, 0u);
    }
    return true;
}

hc_offline_append_result_t hc_offline_log_append(hc_offline_log_t *log,
                                                 const hc_offline_record_t *record) {
    if (!log || !log->region || !record) {
        return HC_OFFLINE_APPEND_INVALID_ARG;
    }
    if (record->event_id[0] == '\0' || record->card_uid[0] == '\0') {
        return HC_OFFLINE_APPEND_INVALID_ARG;
    }

    bool overwrote = false;
    uint32_t slot_index = log->head;

    /* Find a free slot. A slot is free when it is invalid (never written or torn)
     * or already synced/dropped. When none is free the oldest unsynced record is
     * replaced and the caller learns about it. */
    bool have_free = false;
    for (uint32_t i = 0; i < log->capacity; i++) {
        const uint32_t idx = (log->head + i) % log->capacity;
        const uint8_t *slot = slot_cptr(log, idx);
        uint32_t seq = 0u;
        if (!slot_sequence(slot, &seq)) {
            slot_index = idx;
            have_free = true;
            break;
        }
        if (slot_synced(slot)) {
            slot_index = idx;
            have_free = true;
            break;
        }
    }

    if (!have_free) {
        /* Full of unsynced records: the oldest one is replaced and the caller is
         * told. The durable loss counter lives in slot 0 (the header) so a
         * reboot does not reset it and hide the fact that taps were lost. */
        slot_index = log->head;
        overwrote = true;
        write_header(log, log->dropped_total + 1u);
        log->dropped_total++;
    }

    hc_offline_record_t to_write = *record;
    to_write.sequence = log->next_sequence;
    encode_record(NULL, &to_write, slot_ptr(log, slot_index));

    log->next_sequence++;
    if (log->next_sequence == 0u) {
        log->next_sequence = 1u;
    }
    log->head = (slot_index + 1u) % log->capacity;
    log->stats_cached = 0u;

    return overwrote ? HC_OFFLINE_APPEND_OVERWROTE_OLDEST : HC_OFFLINE_APPEND_OK;
}

hc_offline_log_stats_t hc_offline_log_stats(const hc_offline_log_t *log) {
    hc_offline_log_stats_t stats;
    memset(&stats, 0, sizeof(stats));
    if (!log || !log->region) {
        return stats;
    }
    const hc_offline_log_t *mutable_log = (hc_offline_log_t *)log;
    stats.capacity = log->capacity;

    uint32_t oldest_pending = 0u;
    int64_t oldest_at = 0;
    for (uint32_t i = 0; i < log->capacity; i++) {
        const uint8_t *slot = slot_cptr(mutable_log, i);
        uint32_t seq = 0u;
        if (!slot_sequence(slot, &seq)) {
            continue;
        }
        stats.stored++;
        if (slot_synced(slot)) {
            continue;
        }
        stats.pending++;
        if (oldest_pending == 0u || seq < oldest_pending) {
            oldest_pending = seq;
            oldest_at = (int64_t)get_u64(slot + OFF_AT);
        }
    }
    stats.oldest_sequence = oldest_pending;
    stats.oldest_recorded_at_unix = oldest_at;
    /* The durable counter, not a per-slot flag: it survives reboots and also
     * counts losses whose slot has since been reused. */
    stats.dropped = log->dropped_total;
    return stats;
}

uint32_t hc_offline_log_peek_pending(hc_offline_log_t *log, hc_offline_record_t *out,
                                     uint32_t max) {
    if (!log || !log->region || !out || max == 0u) {
        return 0u;
    }

    /* Collect the pending slots with their sequences, then sort by sequence.
     * `capacity` is at most a few thousand, so a simple selection is fine and
     * avoids needing scratch memory proportional to the queue. */
    uint32_t written = 0u;
    uint32_t last_sequence = 0u;

    while (written < max) {
        uint32_t best_seq = 0u;
        uint32_t best_index = 0u;
        for (uint32_t i = 0; i < log->capacity; i++) {
            const uint8_t *slot = slot_cptr(log, i);
            uint32_t seq = 0u;
            if (!slot_sequence(slot, &seq) || slot_synced(slot)) {
                continue;
            }
            if (seq <= last_sequence) {
                continue;
            }
            if (best_seq == 0u || seq < best_seq) {
                best_seq = seq;
                best_index = i;
            }
        }
        if (best_seq == 0u) {
            break;
        }
        decode_record(slot_cptr(log, best_index), &out[written]);
        written++;
        last_sequence = best_seq;
    }

    return written;
}

bool hc_offline_log_find(const hc_offline_log_t *log, const char *event_id,
                         hc_offline_record_t *out) {
    if (!log || !log->region || !event_id || !out) {
        return false;
    }
    hc_offline_log_t *mutable_log = (hc_offline_log_t *)log;
    for (uint32_t i = 0; i < log->capacity; i++) {
        const uint8_t *slot = slot_cptr(mutable_log, i);
        uint32_t seq = 0u;
        if (!slot_sequence(slot, &seq)) {
            continue;
        }
        if (strncmp((const char *)(slot + OFF_EVENT_ID), event_id, HC_OFFLINE_EVENT_ID_MAX) ==
            0) {
            decode_record(slot, out);
            return true;
        }
    }
    return false;
}

bool hc_offline_log_mark_synced(hc_offline_log_t *log, const char *event_id) {
    if (!log || !log->region || !event_id) {
        return false;
    }
    for (uint32_t i = 0; i < log->capacity; i++) {
        uint8_t *slot = slot_ptr(log, i);
        uint32_t seq = 0u;
        if (!slot_sequence(slot, &seq)) {
            continue;
        }
        if (strncmp((const char *)(slot + OFF_EVENT_ID), event_id, HC_OFFLINE_EVENT_ID_MAX) !=
            0) {
            continue;
        }
        if (slot_synced(slot)) {
            return false;
        }
        log->stats_cached = 0u;
        return mark_slot(slot, HC_OFFLINE_SYNCED_MARK);
    }
    return false;
}

uint32_t hc_offline_log_mark_synced_through(hc_offline_log_t *log, uint32_t sequence) {
    if (!log || !log->region || sequence == 0u) {
        return 0u;
    }
    uint32_t marked = 0u;
    for (uint32_t i = 0; i < log->capacity; i++) {
        uint8_t *slot = slot_ptr(log, i);
        uint32_t seq = 0u;
        if (!slot_sequence(slot, &seq) || seq > sequence || slot_synced(slot)) {
            continue;
        }
        if (mark_slot(slot, HC_OFFLINE_SYNCED_MARK)) {
            marked++;
        }
    }
    if (marked > 0u) {
        log->stats_cached = 0u;
    }
    return marked;
}

bool hc_offline_log_nearly_full(const hc_offline_log_t *log, uint32_t threshold_percent) {
    if (!log || !log->region || log->capacity == 0u) {
        return false;
    }
    const hc_offline_log_stats_t stats = hc_offline_log_stats(log);
    return (uint64_t)stats.pending * 100u >=
           (uint64_t)log->capacity * threshold_percent;
}
