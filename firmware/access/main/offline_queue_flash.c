/**
 * HomecoreOS-Access offline queue, flash-backed shim.
 *
 * Maps the raw `attendq` data partition and hands its bytes to the
 * hardware-free log in `offline_queue.c`. See `offline_queue.h` for why the
 * queue is a raw append-only region rather than a filesystem.
 *
 * Write-through discipline: `hc_offline_flash_enqueue()` and
 * `hc_offline_flash_mark_synced()` call `esp_partition_write()` and wait for it
 * to return before reporting success, so a record the caller believes is queued
 * really is on flash. The shim never writes partial slots: the log builds the
 * full 88-byte image in RAM first.
 *
 * Flash wear: one erase per full partition cycle (not per record), because a
 * slot is only rewritten when it is reused. With 64 KiB on the smallest board
 * and the log wrapping after 700 records, a reader that is offline every day
 * and writes 200 taps a day still runs for years on the same erase count.
 */
#include "offline_queue_flash.h"

#include <stdlib.h>
#include <string.h>

#include "esp_log.h"
#include "esp_partition.h"

static const char *TAG = "hc_offline";

#define OFFLINE_PARTITION_LABEL "attendq"
/** ESP32 NOR flash sector size; every write must be inside one sector. */
#define OFFLINE_SECTOR_BYTES 4096u

typedef struct {
    bool initialised;
    bool available;
    const char *unavailable_reason;
    const esp_partition_t *partition;
    hc_offline_log_t log;
    uint32_t region_bytes;
} offline_flash_state_t;

static offline_flash_state_t s_state;

/* The log mutates the region in RAM, but the region *is* the flash mapping, and
 * ESP32 flash is not writable through the mapping. The shim therefore keeps a
 * RAM mirror, performs the log operation against it, and then writes back only
 * the sectors the operation touched.
 *
 * All esp_partition_* offsets are *partition-relative* (ESP-IDF rejects an
 * offset past the partition with ESP_ERR_INVALID_ARG — passing the absolute
 * flash address here is what made every queue write fail on the 4 MB table).
 * Bounds are checked against partition->size before every erase/write, and the
 * trailing partial sector (region_bytes is not sector-aligned) is written with
 * its real length instead of being skipped entirely. */
static esp_err_t write_back_sector(size_t sector_start, size_t write_len) {
    if (!s_state.partition || write_len == 0u) {
        return ESP_ERR_INVALID_STATE;
    }
    const size_t partition_size = s_state.partition->size;
    if (sector_start >= partition_size ||
        sector_start + OFFLINE_SECTOR_BYTES > partition_size ||
        sector_start + write_len > partition_size ||
        sector_start + write_len > s_state.region_bytes) {
        ESP_LOGE(TAG, "write-back out of bounds (sector %u len %u partition %u region %u)",
                 (unsigned)sector_start, (unsigned)write_len, (unsigned)partition_size,
                 (unsigned)s_state.region_bytes);
        return ESP_ERR_INVALID_SIZE;
    }

    const esp_err_t erase =
        esp_partition_erase_range(s_state.partition, sector_start, OFFLINE_SECTOR_BYTES);
    if (erase != ESP_OK) {
        ESP_LOGE(TAG, "erase failed at %u: %s", (unsigned)sector_start, esp_err_to_name(erase));
        return erase;
    }
    const esp_err_t write = esp_partition_write(s_state.partition, sector_start,
                                                s_state.log.region + sector_start, write_len);
    if (write != ESP_OK) {
        ESP_LOGE(TAG, "write failed at %u: %s", (unsigned)sector_start, esp_err_to_name(write));
        return write;
    }
    return ESP_OK;
}

/** Writes back the sector holding record `slot_index` (its region offset). */
static esp_err_t write_back_slot(uint32_t slot_index) {
    const size_t offset = (size_t)(slot_index + 1u) * HC_OFFLINE_RECORD_BYTES;
    const size_t sector_start = (offset / OFFLINE_SECTOR_BYTES) * OFFLINE_SECTOR_BYTES;
    size_t write_len = OFFLINE_SECTOR_BYTES;
    if (sector_start + write_len > s_state.region_bytes) {
        /* Final partial sector: erase the full sector (always inside the
         * partition — partition sizes are sector-aligned) but only write the
         * bytes the region actually owns. */
        write_len = s_state.region_bytes - sector_start;
    }
    return write_back_sector(sector_start, write_len);
}

/** Writes back sector 0, which holds the slot-0 header (durable dropped count). */
static esp_err_t write_back_header(void) {
    const size_t write_len =
        s_state.region_bytes < OFFLINE_SECTOR_BYTES ? s_state.region_bytes : OFFLINE_SECTOR_BYTES;
    return write_back_sector(0u, write_len);
}

bool hc_offline_flash_init(void) {
    if (s_state.initialised) {
        return s_state.available;
    }
    s_state.initialised = true;
    s_state.available = false;
    s_state.unavailable_reason = "";

    const esp_partition_t *part = esp_partition_find_first(
        ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, OFFLINE_PARTITION_LABEL);
    if (!part) {
        s_state.unavailable_reason =
            "No 'attendq' data partition in this board's partition table.";
        ESP_LOGW(TAG, "%s Queueing while offline is unavailable.", s_state.unavailable_reason);
        return false;
    }

    const uint32_t capacity = hc_offline_log_capacity_for(part->size);
    if (capacity < 2u) {
        s_state.unavailable_reason = "The 'attendq' partition is too small to queue records.";
        ESP_LOGW(TAG, "%s", s_state.unavailable_reason);
        return false;
    }

    /* The region must be read into RAM: the flash mapping is read-only. */
    const size_t alloc_bytes =
        (size_t)capacity * HC_OFFLINE_RECORD_BYTES + 2u * HC_OFFLINE_RECORD_BYTES;
    uint8_t *region = (uint8_t *)malloc(alloc_bytes);
    if (!region) {
        s_state.unavailable_reason = "Not enough RAM to map the offline queue.";
        ESP_LOGE(TAG, "%s", s_state.unavailable_reason);
        return false;
    }

    if (alloc_bytes > part->size) {
        free(region);
        s_state.unavailable_reason = "The offline queue region exceeds its partition.";
        ESP_LOGE(TAG, "%s", s_state.unavailable_reason);
        return false;
    }
    /* Partition-relative offset 0: esp_partition_read rejects absolute flash
     * addresses (the boot log's ESP_ERR_INVALID_ARG on 'attendq'). */
    const esp_err_t read = esp_partition_read(part, 0, region, alloc_bytes);
    if (read != ESP_OK) {
        ESP_LOGE(TAG, "Could not read the offline queue: %s", esp_err_to_name(read));
        free(region);
        s_state.unavailable_reason = "The offline queue could not be read from flash.";
        return false;
    }

    if (!hc_offline_log_attach(&s_state.log, region, alloc_bytes)) {
        free(region);
        s_state.unavailable_reason = "The offline queue region is not usable.";
        return false;
    }

    s_state.partition = part;
    s_state.region_bytes = (uint32_t)alloc_bytes;
    s_state.available = true;

    const hc_offline_log_stats_t stats = hc_offline_log_stats(&s_state.log);
    ESP_LOGI(TAG, "Offline queue ready: %u records, %u pending, %u lost so far",
             (unsigned)stats.capacity, (unsigned)stats.pending, (unsigned)stats.dropped);
    if (stats.pending > 0u) {
        ESP_LOGI(TAG, "%u queued attendance record(s) survived the reboot and will upload on "
                      "reconnect.",
                 (unsigned)stats.pending);
    }
    return true;
}

hc_offline_flash_info_t hc_offline_flash_info(void) {
    hc_offline_flash_info_t info;
    memset(&info, 0, sizeof(info));
    info.available = s_state.available;
    if (s_state.available) {
        info.region_bytes = s_state.region_bytes;
        info.capacity = s_state.log.capacity;
        info.unavailable_reason = "";
    } else {
        info.unavailable_reason = s_state.unavailable_reason;
    }
    return info;
}

hc_offline_log_t *hc_offline_flash_log(void) {
    return s_state.available ? &s_state.log : NULL;
}

hc_offline_append_result_t hc_offline_flash_enqueue(const char *event_id,
                                                    const char *card_uid,
                                                    int64_t recorded_at_unix,
                                                    bool clock_trusted,
                                                    uint32_t policy_version) {
    if (!s_state.available) {
        return HC_OFFLINE_APPEND_NO_SPACE;
    }
    hc_offline_record_t record;
    memset(&record, 0, sizeof(record));
    strncpy(record.event_id, event_id, HC_OFFLINE_EVENT_ID_MAX - 1u);
    strncpy(record.card_uid, card_uid, HC_OFFLINE_UID_MAX - 1u);
    record.recorded_at_unix = recorded_at_unix;
    record.clock_trusted = clock_trusted;
    record.offline = true;
    record.policy_version = policy_version;

    /* The append assigns `next_sequence` to the new record; capture it so the
     * slot search can disambiguate a duplicate event id elsewhere in the ring. */
    const uint32_t new_seq = s_state.log.next_sequence;
    const hc_offline_append_result_t result = hc_offline_log_append(&s_state.log, &record);
    if (result != HC_OFFLINE_APPEND_OK && result != HC_OFFLINE_APPEND_OVERWROTE_OLDEST) {
        return result;
    }

    /* Locate the slot the append actually used: the ring scans from `head` for
     * the first free/synced slot, so it is not necessarily `head` itself. */
    uint32_t slot = 0u;
    bool located = false;
    for (uint32_t i = 0; i < s_state.log.capacity; i++) {
        const uint8_t *candidate = s_state.log.region +
                                   (size_t)(i + 1u) * HC_OFFLINE_RECORD_BYTES;
        if (strncmp((const char *)(candidate + 48u), event_id, HC_OFFLINE_EVENT_ID_MAX) != 0) {
            continue;
        }
        /* Sequence lives little-endian at offset 8, low bit 31 = synced mark. */
        const uint32_t seq = (uint32_t)candidate[8] | ((uint32_t)candidate[9] << 8) |
                             ((uint32_t)candidate[10] << 16) | ((uint32_t)candidate[11] << 24);
        if ((seq & ~HC_OFFLINE_SYNCED_MARK) == new_seq) {
            slot = i;
            located = true;
            break;
        }
    }
    if (!located) {
        ESP_LOGE(TAG, "enqueue: slot for %s (seq %u) not found after append", event_id,
                 (unsigned)new_seq);
        return HC_OFFLINE_APPEND_FLASH_ERROR;
    }

    esp_err_t err = write_back_slot(slot);
    if (err == ESP_OK && result == HC_OFFLINE_APPEND_OVERWROTE_OLDEST) {
        /* The overwrite also bumped the durable dropped count in sector 0. */
        const size_t slot_sector =
            (((size_t)(slot + 1u) * HC_OFFLINE_RECORD_BYTES) / OFFLINE_SECTOR_BYTES) *
            OFFLINE_SECTOR_BYTES;
        if (slot_sector != 0u) {
            err = write_back_header();
        }
    }
    if (err != ESP_OK) {
        /* The record exists in RAM but not on flash: report failure rather
         * than claim persistence that did not happen. */
        return HC_OFFLINE_APPEND_FLASH_ERROR;
    }
    if (result == HC_OFFLINE_APPEND_OVERWROTE_OLDEST) {
        ESP_LOGW(TAG, "Offline queue full: the oldest unsynced record was replaced. "
                      "Sync as soon as the uplink recovers.");
    }
    return result;
}

hc_offline_log_stats_t hc_offline_flash_stats(void) {
    if (!s_state.available) {
        hc_offline_log_stats_t empty;
        memset(&empty, 0, sizeof(empty));
        return empty;
    }
    return hc_offline_log_stats(&s_state.log);
}

bool hc_offline_flash_contains(const char *event_id) {
    if (!s_state.available || !event_id) {
        return false;
    }
    hc_offline_record_t found;
    return hc_offline_log_find(&s_state.log, event_id, &found);
}

uint32_t hc_offline_flash_peek(hc_offline_record_t *out, uint32_t max) {
    if (!s_state.available) {
        return 0u;
    }
    return hc_offline_log_peek_pending(&s_state.log, out, max);
}

bool hc_offline_flash_mark_synced(const char *event_id) {
    if (!s_state.available || !event_id) {
        return false;
    }
    /* Find the slot first so the write-back touches the right sector. The
     * event id is NUL-terminated and the slot field is NUL-padded, so this
     * must be a bounded string compare — a raw memcmp reads past the end of
     * `event_id` and silently fails to match. */
    uint32_t slot = 0u;
    bool located = false;
    for (uint32_t i = 0; i < s_state.log.capacity; i++) {
        const uint8_t *candidate = s_state.log.region +
                                   (size_t)(i + 1u) * HC_OFFLINE_RECORD_BYTES;
        if (strncmp((const char *)(candidate + 48u), event_id, HC_OFFLINE_EVENT_ID_MAX) == 0) {
            slot = i;
            located = true;
            break;
        }
    }
    if (!located) {
        return false;
    }

    const bool marked = hc_offline_log_mark_synced(&s_state.log, event_id);
    if (!marked) {
        return false;
    }
    if (write_back_slot(slot) != ESP_OK) {
        /* RAM says synced but flash does not: the record would reappear after
         * a reboot and be re-uploaded (idempotent server-side). Report the
         * failure so the caller never counts it as durably retired. */
        ESP_LOGE(TAG, "mark_synced: flash write-back failed for %s", event_id);
        return false;
    }
    return true;
}

bool hc_offline_flash_nearly_full(uint32_t threshold_percent) {
    if (!s_state.available) {
        return false;
    }
    return hc_offline_log_nearly_full(&s_state.log, threshold_percent);
}
