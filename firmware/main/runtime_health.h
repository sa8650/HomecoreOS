#pragma once

/**
 * Lightweight runtime health facts for the heartbeat.
 *
 * These exist to answer "why is this board hot / rebooting / not reconnecting?"
 * from the cloud, without a serial cable and without polling the board:
 *
 *   - `free_heap_bytes` / `min_free_heap_bytes` separate a leaking image from a
 *     healthy one (a steady decline is a leak, a flat low value is a design
 *     limit);
 *   - `uptime_sec` plus `reset_reason` reveal a reset loop (a board that reports
 *     a small uptime with `TASK_WDT` or `BROWNOUT` every time is not a software
 *     bug to hide — brownout is a power/regulator finding);
 *   - `supervision_stack_high_water` shows a stack that is about to overflow;
 *   - `peripheral_error` carries the first peripheral failure (RC522, display,
 *     buzzer) discovered since boot.
 *
 * Everything is measured, nothing is inferred, and the block is only sent when
 * the values exist. It is small (six integers and one short string) and travels
 * inside the heartbeat the board already sends, so it adds no traffic.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    uint32_t free_heap_bytes;
    uint32_t min_free_heap_bytes;
    uint32_t uptime_sec;
    /** esp_reset_reason_t value as an integer (stable across IDF versions). */
    uint8_t reset_reason;
    /** Free stack bytes left at the deepest point seen on the supervision task. */
    uint32_t supervision_stack_high_water;
    /** First peripheral error since boot, "" when none was recorded. */
    const char *peripheral_error;
} hc_runtime_health_t;

/** Fills `out` from the running image. Safe to call from any task. */
void hc_collect_runtime_health(hc_runtime_health_t *out);

/**
 * Registers the supervision task whose stack high-water mark is reported.
 *
 * Called once by the task itself (a task handle is only valid there), so the
 * reported number belongs to the loop that matters.
 */
void hc_runtime_health_bind_task(void);

/** Records the first peripheral error since boot (later ones are ignored). */
void hc_runtime_health_note_peripheral_error(const char *error);

/** Human-readable reset reason, for the local recovery console only. */
const char *hc_runtime_health_reset_reason_name(uint8_t reason);

#ifdef __cplusplus
}
#endif
