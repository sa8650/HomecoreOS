#include "runtime_health.h"

#include <string.h>
#include "esp_heap_caps.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static TaskHandle_t s_supervision_task = NULL;
static char s_peripheral_error[96] = {0};

void hc_runtime_health_bind_task(void) {
    s_supervision_task = xTaskGetCurrentTaskHandle();
}

void hc_runtime_health_note_peripheral_error(const char *error) {
    /* First error wins: a reader with a dead RC522 reports that, not the twenty
     * "no card" retries that follow it. */
    if (!error || error[0] == '\0' || s_peripheral_error[0] != '\0') return;
    size_t len = strlen(error);
    if (len >= sizeof(s_peripheral_error)) len = sizeof(s_peripheral_error) - 1;
    memcpy(s_peripheral_error, error, len);
    s_peripheral_error[len] = '\0';
}

void hc_collect_runtime_health(hc_runtime_health_t *out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));

    out->free_heap_bytes = (uint32_t)heap_caps_get_free_size(MALLOC_CAP_DEFAULT);
    out->min_free_heap_bytes = (uint32_t)heap_caps_get_minimum_free_size(MALLOC_CAP_DEFAULT);

    const int64_t uptime_us = esp_timer_get_time();
    if (uptime_us > 0) {
        out->uptime_sec = (uint32_t)(uptime_us / 1000000LL);
    }

    out->reset_reason = (uint8_t)esp_reset_reason();

    if (s_supervision_task) {
        /* `uxTaskGetStackHighWaterMark` returns the *minimum* free stack in
         * words on ESP-IDF; convert to bytes so the number is comparable with
         * the configured stack size. */
        UBaseType_t words = uxTaskGetStackHighWaterMark(s_supervision_task);
        out->supervision_stack_high_water = (uint32_t)words * sizeof(StackType_t);
    }

    out->peripheral_error = s_peripheral_error[0] ? s_peripheral_error : NULL;
}

const char *hc_runtime_health_reset_reason_name(uint8_t reason) {
    switch ((esp_reset_reason_t)reason) {
        case ESP_RST_UNKNOWN: return "unknown";
        case ESP_RST_POWERON: return "power_on";
        case ESP_RST_EXT: return "external";
        case ESP_RST_SW: return "software";
        case ESP_RST_PANIC: return "panic";
        case ESP_RST_INT_WDT: return "interrupt_watchdog";
        case ESP_RST_TASK_WDT: return "task_watchdog";
        case ESP_RST_WDT: return "watchdog";
        case ESP_RST_DEEPSLEEP: return "deepsleep";
        case ESP_RST_BROWNOUT: return "brownout";
        case ESP_RST_SDIO: return "sdio";
        default: return "other";
    }
}
