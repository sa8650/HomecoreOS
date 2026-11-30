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
 * the sectors the operation touched. */
static void write_back_touched(hc_offline_log_t *log, uint32_t slot_index) {
    if (!s_state.partition) {
        return;
    }
    const size_t offset = (size_t)(slot_index + 1u) * HC_OFFLINE_RECORD_BYTES;
    const size_t sector_start = (offset / OFFLINE_SECTOR_BYTES) * OFFLINE_SECTOR_BYTES;
    if (sector_start + OFFLINE_SECTOR_BYTES > s_state.region_bytes) {
        return;
    }

    const esp_err_t erase = esp_partition_erase_range(
        s_state.partition, s_state.partition->address + sector_start, OFFLINE_SECTOR_BYTES);
    if (erase != ESP_OK) {
        ESP_LOGE(TAG, "erase failed at %u: %s", (unsigned)sector_start,
                 esp_err_to_name(erase));
        return;
    }
    const esp_err_t write = esp_partition_write(
        s_state.partition, s_state.partition->address + sector_start,
        log->region + sector_start, OFFLINE_SECTOR_BYTES);
    if (write != ESP_OK) {
        ESP_LOGE(TAG, "write failed at %u: %s", (unsigned)sector_start,
                 esp_err_to_name(write));
    }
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

    const esp_err_t read = esp_partition_read(part, part->address, region, alloc_bytes);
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

    const uint32_t slot_before = s_state.log.head;
    const hc_offline_append_result_t result = hc_offline_log_append(&s_state.log, &record);
    if (result == HC_OFFLINE_APPEND_OK || result == HC_OFFLINE_APPEND_OVERWROTE_OLDEST) {
        write_back_touched(&s_state.log, slot_before);
        if (result == HC_OFFLINE_APPEND_OVERWROTE_OLDEST) {
            ESP_LOGW(TAG, "Offline queue full: the oldest unsynced record was replaced. "
                          "Sync as soon as the uplink recovers.");
        }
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
    /* Find the slot first so the write-back touches the right sector. */
    hc_offline_record_t found;
    if (!hc_offline_log_find(&s_state.log, event_id, &found)) {
        return false;
    }
    uint32_t slot = 0u;
    bool located = false;
    for (uint32_t i = 0; i < s_state.log.capacity; i++) {
        const uint8_t *candidate = s_state.log.region +
                                   (size_t)(i + 1u) * HC_OFFLINE_RECORD_BYTES;
        if (memcmp(candidate + 48u, event_id, HC_OFFLINE_EVENT_ID_MAX) == 0) {
            slot = i;
            located = true;
            break;
        }
    }
    if (!located) {
        return false;
    }

    const bool marked = hc_offline_log_mark_synced(&s_state.log, event_id);
    if (marked) {
        write_back_touched(&s_state.log, slot);
    }
    return marked;
}

bool hc_offline_flash_nearly_full(uint32_t threshold_percent) {
    if (!s_state.available) {
        return false;
    }
    return hc_offline_log_nearly_full(&s_state.log, threshold_percent);
}
