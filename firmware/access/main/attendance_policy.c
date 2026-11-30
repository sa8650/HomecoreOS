#include "attendance_policy.h"

#include <stdio.h>
#include <string.h>

/** Same 16-column truncation rule as `truncateDisplayText()` in TypeScript. */
void hc_policy_truncate_display(const char *input, char *out, size_t out_cap, size_t max_len) {
    if (!out || out_cap == 0) return;
    out[0] = '\0';
    if (!input) return;

    size_t written = 0;
    size_t src = 0;
    /* Drop leading/trailing whitespace and every non-printable-ASCII byte,
     * then cut to max_len — the TS implementation's `.replace(/[^\x20-\x7E]/g,"").trim()`. */
    while (input[src] != '\0' && written + 1 < out_cap) {
        unsigned char c = (unsigned char)input[src++];
        if (c < 0x20 || c > 0x7E) continue;
        out[written++] = (char)c;
    }
    out[written] = '\0';

    /* trim */
    size_t start = 0;
    while (out[start] == ' ' || out[start] == '\t') start++;
    if (start > 0) {
        memmove(out, out + start, strlen(out + start) + 1);
    }
    size_t len = strlen(out);
    while (len > 0 && (out[len - 1] == ' ' || out[len - 1] == '\t')) {
        out[--len] = '\0';
    }

    size_t cap = max_len < out_cap - 1 ? max_len : out_cap - 1;
    if (len > cap) out[cap] = '\0';
}

bool hc_policy_parse_hhmm(const char *text, uint16_t *out_minutes) {
    if (!text || !out_minutes) return false;
    int hh = -1;
    int mm = -1;
    if (sscanf(text, "%2d:%2d", &hh, &mm) != 2) return false;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return false;
    /* Reject trailing junk: "09:00x" is not a time. */
    if (strlen(text) != 5) return false;
    *out_minutes = (uint16_t)(hh * 60 + mm);
    return true;
}

static uint16_t clamp_u16(uint16_t value, uint16_t min, uint16_t max) {
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

void hc_policy_sanitize(hc_attendance_policy_t *policy) {
    if (!policy) return;

    if (policy->attendance_mode != HC_POLICY_MODE_CHECK_IN_ONLY &&
        policy->attendance_mode != HC_POLICY_MODE_CHECK_IN_OUT) {
        policy->attendance_mode = HC_POLICY_MODE_CHECK_IN_OUT;
    }
    if (policy->repeat_check_in_policy != HC_POLICY_REPEAT_IGNORE &&
        policy->repeat_check_in_policy != HC_POLICY_REPEAT_FLAG_DUPLICATE &&
        policy->repeat_check_in_policy != HC_POLICY_REPEAT_REJECT) {
        policy->repeat_check_in_policy = HC_POLICY_REPEAT_IGNORE;
    }
    if (policy->rejected_scan_behavior != HC_POLICY_RECORD_AND_FLAG &&
        policy->rejected_scan_behavior != HC_POLICY_REJECT) {
        policy->rejected_scan_behavior = HC_POLICY_REJECT;
    }

    policy->check_in_open_min = clamp_u16(policy->check_in_open_min, 0, 1439);
    policy->check_in_close_min = clamp_u16(policy->check_in_close_min, 0, 1439);
    policy->work_start_min = clamp_u16(policy->work_start_min, 0, 1439);
    policy->work_end_min = clamp_u16(policy->work_end_min, 0, 1439);
    policy->late_grace_min = clamp_u16(policy->late_grace_min, 0, 240);
    policy->check_out_open_min = clamp_u16(policy->check_out_open_min, 0, 1439);
    policy->check_out_close_min = clamp_u16(policy->check_out_close_min, 0, 1439);
    policy->early_departure_grace_min =
        clamp_u16(policy->early_departure_grace_min, 0, 240);
    policy->min_checkout_interval_min =
        clamp_u16(policy->min_checkout_interval_min, 0, 480);
    policy->scan_debounce_sec = clamp_u16(policy->scan_debounce_sec, 2, 300);

    policy->working_days_mask &= 0x7F; /* 0..6 only */
    if (policy->working_days_mask == 0) {
        policy->working_days_mask = 0x3E; /* Mon..Fri, the TS default */
    }
}

uint32_t hc_policy_fingerprint(const hc_attendance_policy_t *policy) {
    if (!policy) return 0;
    char canonical[192];
    char days[16];
    size_t pos = 0;
    days[0] = '\0';
    for (int d = 0; d < 7; d++) {
        if (policy->working_days_mask & (1u << d)) {
            if (pos > 0 && pos + 1 < sizeof(days)) days[pos++] = ',';
            if (pos + 1 < sizeof(days)) days[pos++] = (char)('0' + d);
        }
    }
    days[pos < sizeof(days) ? pos : sizeof(days) - 1] = '\0';

    snprintf(
        canonical,
        sizeof(canonical),
        "%s|%02u:%02u|%02u:%02u|%02u:%02u|%02u:%02u|%u|%d|%d|%02u:%02u|%02u:%02u|%u|%d|%d|%u|%u|%d|%d|%s|%d|%s|UTC",
        policy->attendance_mode == HC_POLICY_MODE_CHECK_IN_ONLY ? "check_in_only"
                                                               : "check_in_out",
        policy->check_in_open_min / 60, policy->check_in_open_min % 60,
        policy->check_in_close_min / 60, policy->check_in_close_min % 60,
        policy->work_start_min / 60, policy->work_start_min % 60,
        policy->work_end_min / 60, policy->work_end_min % 60,
        policy->late_grace_min,
        policy->allow_late_check_in ? 1 : 0,
        policy->allow_after_hours_check_in ? 1 : 0,
        policy->check_out_open_min / 60, policy->check_out_open_min % 60,
        policy->check_out_close_min / 60, policy->check_out_close_min % 60,
        policy->early_departure_grace_min,
        policy->allow_early_checkout ? 1 : 0,
        policy->allow_late_checkout ? 1 : 0,
        policy->min_checkout_interval_min,
        policy->scan_debounce_sec,
        (int)policy->repeat_check_in_policy,
        policy->allow_repeat_check_in_after_checkout ? 1 : 0,
        days,
        policy->enforce_working_days ? 1 : 0,
        policy->rejected_scan_behavior == HC_POLICY_RECORD_AND_FLAG ? "record_and_flag"
                                                                   : "reject"
    );

    uint32_t hash = 0x811c9dc5u;
    for (size_t i = 0; canonical[i] != '\0'; i++) {
        hash ^= (uint32_t)(unsigned char)canonical[i];
        hash *= 0x01000193u;
    }
    return hash;
}

const char *hc_policy_reason_token(hc_policy_reason_t reason) {
    switch (reason) {
        case HC_POLICY_REASON_OK: return "ok";
        case HC_POLICY_REASON_DUPLICATE_DEBOUNCED: return "duplicate_debounced";
        case HC_POLICY_REASON_ALREADY_CHECKED_IN: return "already_checked_in";
        case HC_POLICY_REASON_SHIFT_ALREADY_COMPLETED: return "shift_already_completed";
        case HC_POLICY_REASON_CHECK_IN_NOT_OPEN_YET: return "check_in_not_open_yet";
        case HC_POLICY_REASON_CHECK_IN_WINDOW_CLOSED: return "check_in_window_closed";
        case HC_POLICY_REASON_CHECKOUT_TOO_SOON: return "checkout_too_soon";
        case HC_POLICY_REASON_CHECKOUT_NOT_YET_OPEN: return "checkout_not_yet_open";
        case HC_POLICY_REASON_CHECKOUT_WINDOW_CLOSED: return "checkout_window_closed";
        case HC_POLICY_REASON_EARLY_CHECKOUT_NOT_ALLOWED: return "early_checkout_not_allowed";
        case HC_POLICY_REASON_NOT_CHECKED_IN: return "not_checked_in";
        case HC_POLICY_REASON_NON_WORKING_DAY: return "non_working_day";
        default: return "unknown";
    }
}

const char *hc_policy_event_token(hc_policy_event_t event) {
    switch (event) {
        case HC_POLICY_EVENT_CHECK_IN: return "check_in";
        case HC_POLICY_EVENT_LATE_CHECK_IN: return "late_check_in";
        case HC_POLICY_EVENT_CHECK_OUT: return "check_out";
        case HC_POLICY_EVENT_DUPLICATE_DEBOUNCED: return "duplicate_debounced";
        case HC_POLICY_EVENT_REJECTED_POLICY: return "rejected_policy";
        case HC_POLICY_EVENT_REJECTED_NON_WORKING_DAY: return "rejected_non_working_day";
        case HC_POLICY_EVENT_REJECTED_AFTER_HOURS: return "rejected_after_hours";
        default: return "none";
    }
}

static void format_minutes(uint16_t minutes, char *out, size_t cap) {
    if (!out || cap == 0) return;
    uint16_t m = (uint16_t)(minutes % 1440);
    snprintf(out, cap, "%02u:%02u", (unsigned)(m / 60), (unsigned)(m % 60));
}

static void set_reason(hc_policy_decision_t *out, const char *text) {
    if (!text) {
        out->reason_text[0] = '\0';
        return;
    }
    snprintf(out->reason_text, sizeof(out->reason_text), "%s", text);
}

static void fill_reject(
    hc_policy_decision_t *out,
    hc_policy_event_t event,
    hc_policy_reason_t reason,
    const char *reason_text,
    const char *line2,
    bool warn_only
) {
    out->accepted = false;
    out->event = event;
    out->reason = reason;
    set_reason(out, reason_text);
    out->needs_review = false;
    (void)warn_only;
    snprintf(out->display_line2, sizeof(out->display_line2), "%s", line2 ? line2 : "Rejected");
}

/**
 * `record_and_flag`: an arrival-time rejection becomes a stored, review-flagged
 * check-in. The worker's `flaggedCheckIn()` is the mirror of this function.
 */
static void flagged_check_in(
    hc_policy_decision_t *out,
    uint16_t now_min,
    const hc_attendance_policy_t *policy,
    const char *why,
    hc_policy_reason_t reason
) {
    const bool is_late = now_min > policy->work_start_min;
    char clock_buf[8];
    /* display_line2 is composed from the caller's time label below; the time
     * string is rebuilt here because this helper runs before it is needed. */
    /* Clamp into a local first: the compiler can then prove this 8-byte buffer
     * is enough. An inline `% 1440u / 60u` does not give it that bound and is
     * rejected under -Werror=format-truncation. */
    const unsigned clamped_min = (unsigned)now_min % 1440u;
    snprintf(clock_buf, sizeof(clock_buf), "%02u:%02u", clamped_min / 60u,
             clamped_min % 60u);

    out->accepted = true;
    out->event = is_late ? HC_POLICY_EVENT_LATE_CHECK_IN : HC_POLICY_EVENT_CHECK_IN;
    out->reason = reason;
    out->late_minutes = is_late ? (uint16_t)(now_min - policy->work_start_min) : 0;
    out->needs_review = true;
    snprintf(out->reason_text, sizeof(out->reason_text),
             "Recorded %s (policy allows record-and-flag).", why ? why : "outside the window");
    snprintf(out->display_line2, sizeof(out->display_line2), "In %s", clock_buf);
}

void hc_policy_evaluate(
    const hc_attendance_policy_t *policy,
    const hc_policy_scan_input_t *input,
    const char *employee_name,
    hc_policy_decision_t *out
) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    if (!policy || !input) {
        out->reason = HC_POLICY_REASON_NOT_CHECKED_IN;
        return;
    }

    hc_policy_truncate_display(employee_name ? employee_name : "Employee",
                               out->display_line1, sizeof(out->display_line1), 16);

    const uint16_t now_min = (uint16_t)(input->local_minutes_of_day % 1440);
    char time_label[HC_POLICY_TIME_STR_MAX];
    if (input->local_time_label[0] != '\0') {
        snprintf(time_label, sizeof(time_label), "%.5s", input->local_time_label);
    } else {
        format_minutes(now_min, time_label, sizeof(time_label));
    }
    char clock_buf[8];
    snprintf(clock_buf, sizeof(clock_buf), "%s", time_label);

    /* ---- 1. Debounce ------------------------------------------------- */
    if (input->last_card_event_epoch_s > 0) {
        int64_t delta = input->now_epoch_s - input->last_card_event_epoch_s;
        if (delta >= 0 && delta < (int64_t)policy->scan_debounce_sec) {
            char msg[HC_POLICY_REASON_MAX];
            long remaining = (long)((int64_t)policy->scan_debounce_sec - delta + 1) / 1;
            snprintf(msg, sizeof(msg), "Duplicate scan ignored (%lds debounce window).",
                     remaining > 0 ? remaining : 1);
            fill_reject(out, HC_POLICY_EVENT_DUPLICATE_DEBOUNCED,
                        HC_POLICY_REASON_DUPLICATE_DEBOUNCED, msg, "Already Scanned", true);
            return;
        }
    }

    /* ---- 2. Working days --------------------------------------------- */
    /* `record_and_flag` only ever turns an *arrival-time* rejection into a
     * stored, review-flagged check-in. State-machine rejections stay
     * rejections (see the TS mirror for the same rule). */
    const uint8_t day = (uint8_t)(input->iso_weekday % 7);
    const bool on_non_working_day =
        policy->enforce_working_days && (policy->working_days_mask & (1u << day)) == 0;
    if (on_non_working_day && policy->rejected_scan_behavior != HC_POLICY_RECORD_AND_FLAG) {
        fill_reject(out, HC_POLICY_EVENT_REJECTED_NON_WORKING_DAY,
                    HC_POLICY_REASON_NON_WORKING_DAY,
                    "Today is a non-working day for this workspace.", "Non-Working Day", false);
        return;
    }

    const bool can_repeat_check_in =
        policy->allow_repeat_check_in_after_checkout && input->daily.exists &&
        input->daily.has_check_out;
    const bool flagged =
        on_non_working_day || policy->rejected_scan_behavior == HC_POLICY_RECORD_AND_FLAG;

    /* ---- 3. Check-in ------------------------------------------------- */
    if (!input->daily.exists || can_repeat_check_in) {
        char buf[8];
        char msg[HC_POLICY_REASON_MAX];

        /* 3a. Before the window. */
        if (now_min < policy->check_in_open_min) {
            if (flagged) {
                flagged_check_in(out, now_min, policy, "before opening",
                                 HC_POLICY_REASON_CHECK_IN_NOT_OPEN_YET);
                return;
            }
            format_minutes(policy->check_in_open_min, buf, sizeof(buf));
            snprintf(msg, sizeof(msg), "Check-in opens at %s.", buf);
            fill_reject(out, HC_POLICY_EVENT_REJECTED_POLICY,
                        HC_POLICY_REASON_CHECK_IN_NOT_OPEN_YET, msg, "Opens Later", false);
            return;
        }

        /* 3b. After the window. */
        if (now_min > policy->check_in_close_min) {
            if (!policy->allow_after_hours_check_in && flagged) {
                flagged_check_in(out, now_min, policy, "after hours",
                                 HC_POLICY_REASON_CHECK_IN_WINDOW_CLOSED);
                return;
            }
            if (!policy->allow_after_hours_check_in) {
                format_minutes(policy->check_in_close_min, buf, sizeof(buf));
                snprintf(msg, sizeof(msg), "Check-in closed at %s.", buf);
                fill_reject(out, HC_POLICY_EVENT_REJECTED_AFTER_HOURS,
                            HC_POLICY_REASON_CHECK_IN_WINDOW_CLOSED, msg, "Check-In Closed",
                            false);
                return;
            }
            out->accepted = true;
            out->event = HC_POLICY_EVENT_LATE_CHECK_IN;
            out->reason = HC_POLICY_REASON_OK;
            out->late_minutes = now_min > policy->work_start_min
                                    ? (uint16_t)(now_min - policy->work_start_min)
                                    : 0;
            out->needs_review = true;
            set_reason(out, "After-hours check-in recorded (allowed by policy).");
            snprintf(out->display_line2, sizeof(out->display_line2), "Late %s", clock_buf);
            return;
        }

        /* 3c. Late. */
        const uint16_t late_threshold =
            (uint16_t)(policy->work_start_min + policy->late_grace_min);
        if (now_min > late_threshold) {
            if (!policy->allow_late_check_in && flagged) {
                flagged_check_in(out, now_min, policy, "after the grace period",
                                 HC_POLICY_REASON_CHECK_IN_WINDOW_CLOSED);
                return;
            }
            if (!policy->allow_late_check_in) {
                format_minutes(late_threshold, buf, sizeof(buf));
                snprintf(msg, sizeof(msg), "Late check-in is not allowed (grace ends %s).", buf);
                fill_reject(out, HC_POLICY_EVENT_REJECTED_POLICY,
                            HC_POLICY_REASON_CHECK_IN_WINDOW_CLOSED, msg, "Too Late", false);
                return;
            }
            out->accepted = true;
            out->event = HC_POLICY_EVENT_LATE_CHECK_IN;
            out->reason = HC_POLICY_REASON_OK;
            out->late_minutes = now_min > policy->work_start_min
                                    ? (uint16_t)(now_min - policy->work_start_min)
                                    : 0;
            snprintf(out->display_line2, sizeof(out->display_line2), "Late %s", clock_buf);
            return;
        }

        /* 3d. On time. */
        out->accepted = true;
        out->event = HC_POLICY_EVENT_CHECK_IN;
        out->reason = HC_POLICY_REASON_OK;
        snprintf(out->display_line2, sizeof(out->display_line2), "In %s", clock_buf);
        return;
    }

    /* ---- 4. Already checked out -------------------------------------- */
    if (input->daily.has_check_out) {
        fill_reject(out, HC_POLICY_EVENT_REJECTED_POLICY,
                    HC_POLICY_REASON_SHIFT_ALREADY_COMPLETED,
                    "Employee has already checked out for today.", "Shift Completed", false);
        return;
    }

    /* ---- 5. Repeat check-in / check-out ------------------------------ */
    if (policy->attendance_mode == HC_POLICY_MODE_CHECK_IN_ONLY) {
        const char *msg = "Check-in already recorded for today (Check-In Only mode).";
        hc_policy_reason_t reason = HC_POLICY_REASON_ALREADY_CHECKED_IN;
        if (policy->repeat_check_in_policy == HC_POLICY_REPEAT_IGNORE ||
            policy->repeat_check_in_policy == HC_POLICY_REPEAT_FLAG_DUPLICATE) {
            fill_reject(out, HC_POLICY_EVENT_DUPLICATE_DEBOUNCED, reason, msg,
                        "Already In Today", true);
        } else {
            fill_reject(out, HC_POLICY_EVENT_REJECTED_POLICY, reason, msg,
                        "Already In Today", false);
        }
        return;
    }

    int64_t elapsed_min = 0;
    if (input->daily.first_check_in_epoch_s > 0 &&
        input->now_epoch_s >= input->daily.first_check_in_epoch_s) {
        elapsed_min =
            (input->now_epoch_s - input->daily.first_check_in_epoch_s) / 60;
    }
    if (elapsed_min < 0) elapsed_min = 0;

    /* 5b. Check-out window not open yet. */
    if (now_min < policy->check_out_open_min) {
        if (elapsed_min < (int64_t)policy->min_checkout_interval_min) {
            char msg[HC_POLICY_REASON_MAX];
            snprintf(msg, sizeof(msg),
                     "Minimum %u min required between check-in and check-out.",
                     (unsigned)policy->min_checkout_interval_min);
            char l2[HC_POLICY_DISPLAY_MAX];
            snprintf(l2, sizeof(l2), "Wait %um Out",
                     (unsigned)(policy->min_checkout_interval_min - elapsed_min));
            fill_reject(out, HC_POLICY_EVENT_REJECTED_POLICY,
                        HC_POLICY_REASON_CHECKOUT_TOO_SOON, msg, l2, true);
            return;
        }
        char buf[8];
        format_minutes(policy->check_out_open_min, buf, sizeof(buf));
        char msg[HC_POLICY_REASON_MAX];
        snprintf(msg, sizeof(msg), "Check-out opens at %s.", buf);
        char l2[HC_POLICY_DISPLAY_MAX];
        snprintf(l2, sizeof(l2), "Out Opens %s", buf);
        fill_reject(out, HC_POLICY_EVENT_REJECTED_POLICY, HC_POLICY_REASON_CHECKOUT_NOT_YET_OPEN,
                    msg, l2, true);
        return;
    }

    /* 5c. Minimum interval. */
    if (elapsed_min < (int64_t)policy->min_checkout_interval_min) {
        char msg[HC_POLICY_REASON_MAX];
        snprintf(msg, sizeof(msg),
                 "Minimum %u min required between check-in and check-out.",
                 (unsigned)policy->min_checkout_interval_min);
        char l2[HC_POLICY_DISPLAY_MAX];
        snprintf(l2, sizeof(l2), "Wait %um Out",
                 (unsigned)((int64_t)policy->min_checkout_interval_min - elapsed_min));
        fill_reject(out, HC_POLICY_EVENT_REJECTED_POLICY, HC_POLICY_REASON_CHECKOUT_TOO_SOON,
                    msg, l2, true);
        return;
    }

    /* 5d. After the check-out window. */
    if (now_min > policy->check_out_close_min && !policy->allow_late_checkout) {
        char buf[8];
        format_minutes(policy->check_out_close_min, buf, sizeof(buf));
        char msg[HC_POLICY_REASON_MAX];
        snprintf(msg, sizeof(msg), "Check-out closed at %s.", buf);
        fill_reject(out, HC_POLICY_EVENT_REJECTED_AFTER_HOURS, HC_POLICY_REASON_CHECKOUT_WINDOW_CLOSED,
                    msg, "Check-Out Closed", false);
        return;
    }

    /* 5e. Early departure. */
    uint16_t early_threshold = 0;
    if (policy->work_end_min > policy->early_departure_grace_min) {
        early_threshold =
            (uint16_t)(policy->work_end_min - policy->early_departure_grace_min);
    }
    const bool early = now_min < early_threshold;
    if (early && !policy->allow_early_checkout) {
        char buf[8];
        format_minutes(early_threshold, buf, sizeof(buf));
        char msg[HC_POLICY_REASON_MAX];
        snprintf(msg, sizeof(msg), "Early check-out is not allowed before %s.", buf);
        fill_reject(out, HC_POLICY_EVENT_REJECTED_POLICY,
                    HC_POLICY_REASON_EARLY_CHECKOUT_NOT_ALLOWED, msg, "Too Early Out", true);
        return;
    }

    /* 5f. Check-out. */
    out->accepted = true;
    out->event = HC_POLICY_EVENT_CHECK_OUT;
    out->reason = HC_POLICY_REASON_OK;
    out->early_departure = early;
    out->worked_minutes = (uint16_t)(elapsed_min > 1440 ? 1440 : elapsed_min);
    out->needs_review = early;
    if (early) {
        set_reason(out, "Early check-out recorded (allowed by policy).");
    }
    snprintf(out->display_line2, sizeof(out->display_line2), "Out %s", clock_buf);
}
