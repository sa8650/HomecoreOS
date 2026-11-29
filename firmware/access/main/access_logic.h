#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define HC_ACCESS_UID_STR_MAX 32
#define HC_ACCESS_EVENT_ID_MAX 48
#define HC_ACCESS_SESSION_ID_MAX 48
#define HC_ACCESS_DISPLAY_LINE_MAX 21
#define HC_ACCESS_DEFAULT_DEBOUNCE_MS 3000U
#define HC_ACCESS_CONFIRM_TIMEOUT_MS 6500U

typedef enum {
    HC_DISPLAY_NONE = 0,
    HC_DISPLAY_SSD1306_OLED = 1,
    HC_DISPLAY_HD44780_I2C = 2,
} hc_access_display_type_t;

typedef enum {
    HC_BUZZER_NONE = 0,
    HC_BUZZER_BOOT_READY = 1,
    HC_BUZZER_SCAN_READ = 2,
    HC_BUZZER_SUCCESS_IN = 3,
    HC_BUZZER_SUCCESS_LATE = 4,
    HC_BUZZER_SUCCESS_OUT = 5,
    HC_BUZZER_ENROLLED = 6,
    HC_BUZZER_WARN_DUPLICATE = 7,
    HC_BUZZER_ERROR_REJECTED = 8,
    HC_BUZZER_OFFLINE_ERR = 9,
} hc_buzzer_pattern_t;

typedef struct {
    uint16_t freq_hz;
    uint16_t on_ms;
    uint16_t pause_ms;
} hc_buzzer_step_t;

typedef struct {
    hc_buzzer_step_t steps[4];
    uint8_t step_count;
} hc_buzzer_plan_t;

typedef struct {
    int16_t rc522_sck;
    int16_t rc522_mosi;
    int16_t rc522_miso;
    int16_t rc522_cs;
    int16_t rc522_rst;
    int16_t buzzer;
    int16_t display_sda;
    int16_t display_scl;
    hc_access_display_type_t display_type;
    uint32_t debounce_ms;
} hc_access_pin_config_t;

typedef enum {
    HC_ACCESS_SCAN_IGNORE_DEBOUNCE = 0,
    HC_ACCESS_SCAN_INVALID_UID = 1,
    HC_ACCESS_SCAN_OFFLINE_REJECT = 2,
    HC_ACCESS_SCAN_UNCONFIGURED_REJECT = 3,
    HC_ACCESS_SCAN_SEND_TO_BACKEND = 4,
} hc_access_scan_action_t;

typedef struct {
    bool configured;
    hc_access_pin_config_t pins;
    char project_id[48];
    char project_slug[32];

    uint32_t boot_session_id;
    uint32_t event_seq;

    // Transient anti-repeat RF field tracking (never persisted, zero PII)
    char last_uid[HC_ACCESS_UID_STR_MAX];
    uint32_t last_uid_ms;
    bool has_last_uid;

    // In-flight scan awaiting authoritative cloud response
    bool awaiting_backend;
    char pending_event_id[HC_ACCESS_EVENT_ID_MAX];
    char pending_uid[HC_ACCESS_UID_STR_MAX];
    uint32_t pending_started_ms;

    // Active server-initiated RFID card enrollment window
    bool enroll_active;
    char enroll_session_id[HC_ACCESS_SESSION_ID_MAX];
    char enroll_label[HC_ACCESS_DISPLAY_LINE_MAX];
    uint32_t enroll_expires_ms;

    // Current 2-line display text + expiry back to idle screen
    char display_line1[HC_ACCESS_DISPLAY_LINE_MAX];
    char display_line2[HC_ACCESS_DISPLAY_LINE_MAX];
    uint32_t message_until_ms;
    bool has_transient_message;
} hc_access_runtime_t;

typedef struct {
    hc_access_scan_action_t action;
    char formatted_uid[HC_ACCESS_UID_STR_MAX];
    char event_id[HC_ACCESS_EVENT_ID_MAX];
    bool is_enrollment_scan;
    char enroll_session_id[HC_ACCESS_SESSION_ID_MAX];
    hc_buzzer_pattern_t immediate_buzzer;
    char line1[HC_ACCESS_DISPLAY_LINE_MAX];
    char line2[HC_ACCESS_DISPLAY_LINE_MAX];
} hc_access_scan_decision_t;

void hc_access_pin_config_defaults(hc_access_pin_config_t *out);
bool hc_access_validate_pins(
    const hc_access_pin_config_t *cfg,
    char *err_buf,
    size_t err_buf_len
);

bool hc_access_format_uid_bytes(
    const uint8_t *uid_bytes,
    size_t uid_len,
    char *out_str,
    size_t out_cap
);

void hc_access_runtime_init(hc_access_runtime_t *rt, uint32_t boot_session_id);

void hc_access_start_enrollment(
    hc_access_runtime_t *rt,
    const char *session_id,
    const char *employee_label,
    uint32_t now_ms,
    uint32_t ttl_ms
);

void hc_access_cancel_enrollment(hc_access_runtime_t *rt);

void hc_access_on_raw_uid(
    hc_access_runtime_t *rt,
    const uint8_t *uid_bytes,
    size_t uid_len,
    uint32_t now_ms,
    bool paired,
    bool wifi_connected,
    bool cloud_reachable,
    hc_access_scan_decision_t *out
);

bool hc_access_on_backend_result(
    hc_access_runtime_t *rt,
    const char *event_id,
    bool accepted,
    const char *tone_name,
    const char *line1,
    const char *line2,
    uint32_t now_ms,
    hc_buzzer_pattern_t *out_buzzer
);

/**
 * Advances enrollment expiry, unconfirmed-scan timeout, and display idle return.
 * Returns a non-zero buzzer pattern when an unconfirmed scan timed out so the
 * hardware gives truthful error feedback instead of silent failure.
 */
hc_buzzer_pattern_t hc_access_tick(
    hc_access_runtime_t *rt,
    uint32_t now_ms,
    bool paired,
    bool wifi_connected,
    bool mqtt_connected
);

hc_buzzer_pattern_t hc_access_tone_from_name(const char *name, bool accepted);
void hc_access_build_buzzer_plan(hc_buzzer_pattern_t pattern, hc_buzzer_plan_t *out);

#ifdef __cplusplus
}
#endif
