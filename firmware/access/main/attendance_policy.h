#pragma once

/**
 * ============================================================================
 * Attendly attendance policy — firmware mirror
 * ============================================================================
 *
 * This is the C implementation of the same decision function that the Worker
 * runs (`packages/shared/src/projects/attendance-policy.ts`,
 * `evaluateAttendanceScan()`). It exists so a board that has lost its uplink can
 * still make the SAME decision the cloud would have made, using the last
 * synchronised policy and authorisation cache.
 *
 * It is hardware-free and has no dependencies beyond the C standard library, so
 * it is unit-tested on the host (`firmware/test/test_attendance_policy.c`)
 * against the shared vectors in
 * `packages/shared/test/attendance-policy-vectors.json`, which the TypeScript
 * implementation runs too. Any divergence fails CI.
 *
 * Rule order (must stay identical to the TypeScript function):
 *
 *   1. Debounce
 *   2. Non-working day (when enforced)
 *   3. No daily record (or repeat-after-checkout allowed):
 *        3a. before check-in opening  3b. after check-in closing
 *        3c. after start+grace        3d. on time
 *   4. Checked out already → completed
 *   5. Checked in:
 *        5a. check_in_only mode      5b. before check-out opening
 *        5c. min interval            5d. after check-out closing
 *        5e. early departure         5f. check-out
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define HC_POLICY_TIME_STR_MAX 6
#define HC_POLICY_DISPLAY_MAX 21
#define HC_POLICY_REASON_MAX 96
#define HC_POLICY_EVENT_ID_MAX 48

typedef enum {
    HC_POLICY_MODE_CHECK_IN_OUT = 0,
    HC_POLICY_MODE_CHECK_IN_ONLY = 1,
} hc_policy_mode_t;

typedef enum {
    HC_POLICY_REPEAT_IGNORE = 0,
    HC_POLICY_REPEAT_FLAG_DUPLICATE = 1,
    HC_POLICY_REPEAT_REJECT = 2,
} hc_policy_repeat_t;

typedef enum {
    HC_POLICY_REJECT = 0,
    HC_POLICY_RECORD_AND_FLAG = 1,
} hc_policy_rejected_behavior_t;

typedef enum {
    HC_POLICY_REASON_OK = 0,
    HC_POLICY_REASON_DUPLICATE_DEBOUNCED,
    HC_POLICY_REASON_ALREADY_CHECKED_IN,
    HC_POLICY_REASON_SHIFT_ALREADY_COMPLETED,
    HC_POLICY_REASON_CHECK_IN_NOT_OPEN_YET,
    HC_POLICY_REASON_CHECK_IN_WINDOW_CLOSED,
    HC_POLICY_REASON_CHECKOUT_TOO_SOON,
    HC_POLICY_REASON_CHECKOUT_NOT_YET_OPEN,
    HC_POLICY_REASON_CHECKOUT_WINDOW_CLOSED,
    HC_POLICY_REASON_EARLY_CHECKOUT_NOT_ALLOWED,
    HC_POLICY_REASON_NOT_CHECKED_IN,
    HC_POLICY_REASON_NON_WORKING_DAY,
} hc_policy_reason_t;

typedef enum {
    HC_POLICY_EVENT_NONE = 0,
    HC_POLICY_EVENT_CHECK_IN,
    HC_POLICY_EVENT_LATE_CHECK_IN,
    HC_POLICY_EVENT_CHECK_OUT,
    HC_POLICY_EVENT_DUPLICATE_DEBOUNCED,
    HC_POLICY_EVENT_REJECTED_POLICY,
    HC_POLICY_EVENT_REJECTED_NON_WORKING_DAY,
    HC_POLICY_EVENT_REJECTED_AFTER_HOURS,
} hc_policy_event_t;

/** The complete cached workspace policy. Field-for-field the TS interface. */
typedef struct {
    hc_policy_mode_t attendance_mode;

    uint16_t check_in_open_min;   /* minutes of day */
    uint16_t check_in_close_min;
    uint16_t work_start_min;
    uint16_t work_end_min;
    uint16_t late_grace_min;      /* 0..240 */
    bool allow_late_check_in;
    bool allow_after_hours_check_in;

    uint16_t check_out_open_min;
    uint16_t check_out_close_min;
    uint16_t early_departure_grace_min; /* 0..240 */
    bool allow_early_checkout;
    bool allow_late_checkout;
    uint16_t min_checkout_interval_min; /* 0..480 */

    uint16_t scan_debounce_sec; /* 2..300 */
    hc_policy_repeat_t repeat_check_in_policy;
    bool allow_repeat_check_in_after_checkout;

    uint8_t working_days_mask; /* bit 0 = Sunday … bit 6 = Saturday */
    bool enforce_working_days;

    hc_policy_rejected_behavior_t rejected_scan_behavior;

    /* Monotonic policy revision; persisted next to every offline decision. */
    uint32_t policy_version;
} hc_attendance_policy_t;

/** What the board knows about the employee's current local day. */
typedef struct {
    bool exists;               /* a daily record exists */
    int64_t first_check_in_epoch_s; /* valid when exists */
    bool has_check_out;
    int64_t last_check_out_epoch_s;
} hc_policy_daily_state_t;

typedef struct {
    /** Seconds since the Unix epoch used for the decision. */
    int64_t now_epoch_s;
    /** Minutes of day (0..1439) in the workspace timezone. */
    uint16_t local_minutes_of_day;
    /** 0 = Sunday … 6 = Saturday in the workspace timezone. */
    uint8_t iso_weekday;
    /** "HH:MM" local time label, computed by the caller's tz resolver. */
    char local_time_label[HC_POLICY_TIME_STR_MAX];

    hc_policy_daily_state_t daily;

    /** When the same card was last accepted, 0 = never. */
    int64_t last_card_event_epoch_s;
} hc_policy_scan_input_t;

typedef struct {
    bool accepted;
    hc_policy_event_t event;
    hc_policy_reason_t reason;
    uint16_t late_minutes;
    bool early_departure;
    uint16_t worked_minutes;
    /** true when the cloud should review the decision (record_and_flag). */
    bool needs_review;
    char reason_text[HC_POLICY_REASON_MAX];
    char display_line1[HC_POLICY_DISPLAY_MAX];
    char display_line2[HC_POLICY_DISPLAY_MAX];
} hc_policy_decision_t;

/** Applies the documented clamps. Never trusts the caller's JSON. */
void hc_policy_sanitize(hc_attendance_policy_t *policy);

/** "HH:MM" → minutes of day; returns false on malformed input. */
bool hc_policy_parse_hhmm(const char *text, uint16_t *out_minutes);

/** FNV-1a fingerprint over the behavioural fields (matches TS helper). */
uint32_t hc_policy_fingerprint(const hc_attendance_policy_t *policy);

/** The single decision function. */
void hc_policy_evaluate(
    const hc_attendance_policy_t *policy,
    const hc_policy_scan_input_t *input,
    const char *employee_name,
    hc_policy_decision_t *out
);

/** Stable token for the reason (used in sync payloads and logs). */
const char *hc_policy_reason_token(hc_policy_reason_t reason);

/** Stable token for the event type (matches AttendlyScanEventType). */
const char *hc_policy_event_token(hc_policy_event_t event);

/** 16-column ASCII-safe truncation, identical to the TS helper. */
void hc_policy_truncate_display(const char *input, char *out, size_t out_cap, size_t max_len);

#ifdef __cplusplus
}
#endif
