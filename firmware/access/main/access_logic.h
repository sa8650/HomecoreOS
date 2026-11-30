#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "attendance_policy.h"

#ifdef __cplusplus
extern "C" {
#endif

#define HC_ACCESS_UID_STR_MAX 32
/** Authorised cards cached for offline use. Sized for a reader, not a campus. */
#define HC_ACCESS_MAX_CACHED_CARDS 128
#define HC_ACCESS_CARD_LABEL_MAX 17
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
    /**
     * The uplink is down and the tap was *queued locally* under the cached
     * policy. This is a real attendance decision and must reach the queue: it
     * replaces the old behaviour of rejecting every tap whenever the cloud was
     * unreachable, which lost attendance whenever Wi-Fi wobbled.
     */
    HC_ACCESS_SCAN_QUEUE_OFFLINE = 2,
    HC_ACCESS_SCAN_UNCONFIGURED_REJECT = 3,
    HC_ACCESS_SCAN_SEND_TO_BACKEND = 4,
    /**
     * The uplink is down and the tap was refused by the cached policy (unknown
     * card, deactivated card, outside the window, ...). Nothing is queued.
     */
    HC_ACCESS_SCAN_OFFLINE_REJECT = 5,
} hc_access_scan_action_t;

/** One card the board may accept while it has no uplink. */
typedef struct {
    char card_uid[HC_ACCESS_UID_STR_MAX];
    char display_name[HC_ACCESS_CARD_LABEL_MAX];
    uint32_t card_seq;
} hc_access_cached_card_t;

/**
 * The authorisation and policy snapshot cached for offline use.
 *
 * Populated from `GET /api/device/project/bootstrap`: only cards that were
 * active at the last successful sync are present, so a card deactivated while
 * the board was offline stops working once the cache is refreshed and cannot be
 * re-added by tapping it. There is deliberately no "allow everything" mode.
 */
typedef struct {
    bool valid;
    /** Epoch seconds of the last successful bootstrap; 0 when never synced. */
    int64_t synced_at_unix;
    /** Policy version this cache was fetched with (0 = never). */
    uint32_t policy_version;
    /**
     * The attendance policy itself, exactly as the Worker evaluated it. The
     * board re-runs the same engine offline, so a tap judged at the door is
     * byte-identical to the decision the Worker would have made.
     */
    hc_attendance_policy_t policy;
    /** Workspace timezone as an IANA name; "" when the board must use UTC. */
    char timezone[48];
    /** How long the cache may be trusted without a refresh (0 = forever). */
    uint32_t max_offline_authorization_hours;
    hc_access_cached_card_t cards[HC_ACCESS_MAX_CACHED_CARDS];
    uint32_t card_count;
} hc_access_offline_cache_t;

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

    /** Authorisation cache and the policy used to judge offline taps. */
    hc_access_offline_cache_t offline;

    /**
     * Wall-clock view for offline decisions. Filled by the caller from whatever
     * time source the board has (SNTP, an external RTC, or the Worker's own
     * timestamp) each time it is refreshed; 0 when unknown.
     *
     * `offline_clock_trusted` is the important one: it is only true while the
     * board believes its clock. Offline records captured while it is false are
     * uploaded with `clockTrusted: false` and the Worker marks them for review.
     */
    int64_t offline_clock_epoch_s;
    bool offline_clock_trusted;
    uint16_t offline_local_minutes_of_day;
    uint8_t offline_iso_weekday;
    char offline_local_time_label[HC_POLICY_TIME_STR_MAX];
    bool offline_daily_exists;
    int64_t offline_daily_first_check_in_epoch_s;
    bool offline_daily_has_check_out;
    int64_t offline_daily_last_check_out_epoch_s;
    int64_t offline_last_card_event_epoch_s;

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

    /**
     * The local verdict when `action == HC_ACCESS_SCAN_QUEUE_OFFLINE`, so the
     * caller can store it in the queue without re-running the policy. Unused
     * for online actions.
     */
    hc_policy_event_t offline_event;
    hc_policy_reason_t offline_reason;
    bool offline_clock_trusted;
    uint32_t offline_policy_version;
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

/**
 * Replaces the offline authorisation cache wholesale.
 *
 * Called once per successful bootstrap. Replacing rather than merging is the
 * point: a card removed from the new list must stop working, and a merge would
 * keep a stale authorisation alive forever.
 */
void hc_access_set_offline_cache(
    hc_access_runtime_t *rt,
    const hc_access_cached_card_t *cards,
    uint32_t card_count,
    int64_t synced_at_unix,
    uint32_t policy_version,
    uint32_t max_offline_authorization_hours
);

/**
 * Parses an RFC 3339 / ISO 8601 UTC timestamp ("2026-11-30T18:04:05.123Z") into
 * Unix seconds.
 *
 * Written by hand rather than with `strptime`/`timegm`: newlib's coverage of
 * those differs between ESP-IDF versions and target libcs, and this is the one
 * conversion that must never silently fail - it is what dates every offline
 * attendance record. A fractional part and a numeric offset (+hh:mm) are
 * accepted; any malformed input returns false and the caller keeps its previous
 * clock anchor rather than jumping to a wrong time.
 */
bool hc_access_parse_rfc3339(const char *text, int64_t *out_epoch_s);

/** Days-from-civil helper used by the timestamp parser (exposed for the test). */
int64_t hc_access_days_from_civil(int year, unsigned month, unsigned day);

/** Inverse of the above: UTC civil date/time for a Unix instant. */
void hc_access_civil_from_epoch(
    int64_t epoch_s,
    int *out_year,
    unsigned *out_month,
    unsigned *out_day,
    unsigned *out_hour,
    unsigned *out_minute,
    unsigned *out_second
);

/** Formats a Unix instant as "YYYY-MM-DDTHH:MM:SSZ"; false on a bad argument. */
bool hc_access_format_rfc3339(int64_t epoch_s, char *out, size_t out_cap);

/** True when the cache exists and is still inside its authorisation window. */
bool hc_access_offline_cache_usable(
    const hc_access_runtime_t *rt,
    int64_t now_unix
);

/** Looks a card up in the cache; returns NULL when it is not authorised. */
const hc_access_cached_card_t *hc_access_offline_lookup(
    const hc_access_runtime_t *rt,
    const char *card_uid
);

/**
 * Associates a cached card with the server-side card id.
 *
 * `card_seq` is a small per-board identifier the Worker sends with the bootstrap
 * so an offline event can name the card without shipping the whole uid again.
 * Returns false when the card is not cached.
 */
bool hc_access_offline_assign_card_seq(
    hc_access_runtime_t *rt,
    const char *card_uid,
    uint32_t card_seq
);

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
