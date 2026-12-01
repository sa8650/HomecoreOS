#include "access_logic.h"
#include <stdio.h>
#include <string.h>

static void safe_copy(char *dst, size_t cap, const char *src) {
    if (!dst || cap == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t n = strlen(src);
    if (n >= cap) n = cap - 1;
    memcpy(dst, src, n);
    dst[n] = '\0';
}

static bool elapsed_at_least(uint32_t now_ms, uint32_t since_ms, uint32_t threshold_ms) {
    return (uint32_t)(now_ms - since_ms) >= threshold_ms;
}

void hc_access_pin_config_defaults(hc_access_pin_config_t *out) {
    if (!out) return;
    out->rc522_sck = -1;
    out->rc522_mosi = -1;
    out->rc522_miso = -1;
    out->rc522_cs = -1;
    out->rc522_rst = -1;
    out->buzzer = -1;
    out->display_sda = -1;
    out->display_scl = -1;
    out->display_type = HC_DISPLAY_NONE;
    out->debounce_ms = HC_ACCESS_DEFAULT_DEBOUNCE_MS;
}



/* --- Timestamp parsing --------------------------------------------------- */

int64_t hc_access_days_from_civil(int year, unsigned month, unsigned day) {
    /* Howard Hinnant's algorithm: exact for the whole proleptic Gregorian
     * calendar, no lookup tables, no libc dependency. */
    const int y = year - (month <= 2u ? 1 : 0);
    const int era = (y >= 0 ? y : y - 399) / 400;
    const unsigned yoe = (unsigned)(y - era * 400);
    const unsigned doy = (153u * (month + (month > 2u ? -3u : 9u)) + 2u) / 5u + day - 1u;
    const unsigned doe = yoe * 365u + yoe / 4u - yoe / 100u + doy;
    return (int64_t)era * 146097LL + (int64_t)doe - 719468LL;
}

static bool parse_fixed_uint(const char *text, size_t digits, unsigned *out) {
    unsigned value = 0;
    for (size_t i = 0; i < digits; i++) {
        if (text[i] < '0' || text[i] > '9') return false;
        value = value * 10u + (unsigned)(text[i] - '0');
    }
    *out = value;
    return true;
}

void hc_access_civil_from_epoch(int64_t epoch_s,
                                int *out_year,
                                unsigned *out_month,
                                unsigned *out_day,
                                unsigned *out_hour,
                                unsigned *out_minute,
                                unsigned *out_second) {
    int64_t days = epoch_s / 86400LL;
    int64_t remainder = epoch_s % 86400LL;
    if (remainder < 0) {
        remainder += 86400LL;
        days -= 1;
    }
    const unsigned hour = (unsigned)(remainder / 3600LL);
    const unsigned minute = (unsigned)((remainder % 3600LL) / 60LL);
    const unsigned second = (unsigned)(remainder % 60LL);

    /* Inverse of days_from_civil (Hinnant). */
    days += 719468LL;
    const int64_t era = (days >= 0 ? days : days - 146096LL) / 146097LL;
    const unsigned doe = (unsigned)(days - era * 146097LL);
    const unsigned yoe = (doe - doe / 1460u + doe / 36524u - doe / 146096u) / 365u;
    const int64_t year = (int64_t)yoe + era * 400LL;
    const unsigned doy = doe - (365u * yoe + yoe / 4u - yoe / 100u);
    const unsigned mp = (5u * doy + 2u) / 153u;
    const unsigned day = doy - (153u * mp + 2u) / 5u + 1u;
    const unsigned month = mp + (mp < 10u ? 3u : -9u);
    const int64_t adjusted_year = year + (month <= 2u ? 1 : 0);

    if (out_year) *out_year = (int)adjusted_year;
    if (out_month) *out_month = month;
    if (out_day) *out_day = day;
    if (out_hour) *out_hour = hour;
    if (out_minute) *out_minute = minute;
    if (out_second) *out_second = second;
}

bool hc_access_format_rfc3339(int64_t epoch_s, char *out, size_t out_cap) {
    if (!out || out_cap < 21u) return false;
    int year = 0;
    unsigned month = 0, day = 0, hour = 0, minute = 0, second = 0;
    hc_access_civil_from_epoch(epoch_s, &year, &month, &day, &hour, &minute, &second);
    const int written = snprintf(out, out_cap, "%04d-%02u-%02uT%02u:%02u:%02uZ", year, month,
                                 day, hour, minute, second);
    return written > 0 && (size_t)written < out_cap;
}

bool hc_access_parse_rfc3339(const char *text, int64_t *out_epoch_s) {
    if (!text || !out_epoch_s) return false;
    /* Shortest accepted form: "YYYY-MM-DDTHH:MM:SSZ" = 20 characters. */
    if (strlen(text) < 20) return false;

    unsigned year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0;
    if (!parse_fixed_uint(text, 4, &year)) return false;
    if (text[4] != '-') return false;
    if (!parse_fixed_uint(text + 5, 2, &month)) return false;
    if (text[7] != '-') return false;
    if (!parse_fixed_uint(text + 8, 2, &day)) return false;
    if (text[10] != 'T' && text[10] != 't' && text[10] != ' ') return false;
    if (!parse_fixed_uint(text + 11, 2, &hour)) return false;
    if (text[13] != ':') return false;
    if (!parse_fixed_uint(text + 14, 2, &minute)) return false;
    if (text[16] != ':') return false;
    if (!parse_fixed_uint(text + 17, 2, &second)) return false;

    if (month < 1u || month > 12u) return false;
    if (day < 1u || day > 31u) return false;
    if (hour > 23u || minute > 59u || second > 60u) return false;

    size_t pos = 19;
    /* Optional fraction: ignored (sub-second precision is not stored). */
    if (text[pos] == '.') {
        pos++;
        size_t digits = 0;
        while (text[pos] >= '0' && text[pos] <= '9') {
            pos++;
            digits++;
        }
        if (digits == 0) return false;
    }

    int32_t offset_seconds = 0;
    if (text[pos] == 'Z' || text[pos] == 'z') {
        pos++;
    } else if (text[pos] == '+' || text[pos] == '-') {
        const int sign = text[pos] == '-' ? -1 : 1;
        unsigned oh = 0, om = 0;
        if (!parse_fixed_uint(text + pos + 1, 2, &oh)) return false;
        if (text[pos + 3] != ':') return false;
        if (!parse_fixed_uint(text + pos + 4, 2, &om)) return false;
        if (oh > 23u || om > 59u) return false;
        offset_seconds = sign * (int32_t)(oh * 3600u + om * 60u);
        pos += 6;
    } else {
        return false;
    }
    if (text[pos] != '\0') return false;

    const int64_t days = hc_access_days_from_civil((int)year, month, day);
    /* Leap seconds are clamped to :59 so the timestamp still sorts correctly. */
    const unsigned effective_second = second > 59u ? 59u : second;
    const int64_t epoch = days * 86400LL + (int64_t)hour * 3600LL +
                          (int64_t)minute * 60LL + (int64_t)effective_second -
                          (int64_t)offset_seconds;
    *out_epoch_s = epoch;
    return true;
}

/* --- Offline authorisation cache ----------------------------------------- */

void hc_access_set_offline_cache(hc_access_runtime_t *rt,
                                 const hc_access_cached_card_t *cards,
                                 uint32_t card_count,
                                 int64_t synced_at_unix,
                                 uint32_t policy_version,
                                 uint32_t max_offline_authorization_hours) {
    if (!rt) return;
    memset(&rt->offline, 0, sizeof(rt->offline));
    rt->offline.synced_at_unix = synced_at_unix;
    rt->offline.policy_version = policy_version;
    rt->offline.max_offline_authorization_hours = max_offline_authorization_hours;
    rt->offline.valid = true;

    if (!cards) return;
    uint32_t stored = 0;
    for (uint32_t i = 0; i < card_count && stored < HC_ACCESS_MAX_CACHED_CARDS; i++) {
        if (cards[i].card_uid[0] == '\0') continue;
        rt->offline.cards[stored] = cards[i];
        rt->offline.cards[stored].card_uid[HC_ACCESS_UID_STR_MAX - 1] = '\0';
        rt->offline.cards[stored].display_name[HC_ACCESS_CARD_LABEL_MAX - 1] = '\0';
        stored++;
    }
    rt->offline.card_count = stored;
}

bool hc_access_offline_cache_usable(const hc_access_runtime_t *rt, int64_t now_unix) {
    if (!rt || !rt->offline.valid) return false;
    if (rt->offline.synced_at_unix <= 0) return false;
    const uint32_t hours = rt->offline.max_offline_authorization_hours;
    /* 0 means "no time limit" and is only reachable when an operator
     * deliberately configured it; the Worker always sends a real value. */
    if (hours == 0) return true;
    if (now_unix <= 0) {
        /* The clock is not set, so the age of the cache cannot be established.
         * Treating that as "still fresh" would let a board with a dead RTC
         * accept a card deactivated months ago. */
        return false;
    }
    const int64_t age_seconds = now_unix - rt->offline.synced_at_unix;
    if (age_seconds < 0) return false; /* clock moved backwards: do not trust */
    return age_seconds <= (int64_t)hours * 3600;
}

const hc_access_cached_card_t *hc_access_offline_lookup(const hc_access_runtime_t *rt,
                                                        const char *card_uid) {
    if (!rt || !card_uid) return NULL;
    for (uint32_t i = 0; i < rt->offline.card_count; i++) {
        if (strcmp(rt->offline.cards[i].card_uid, card_uid) == 0) {
            return &rt->offline.cards[i];
        }
    }
    return NULL;
}

bool hc_access_offline_assign_card_seq(hc_access_runtime_t *rt, const char *card_uid,
                                       uint32_t card_seq) {
    if (!rt || !card_uid) return false;
    for (uint32_t i = 0; i < rt->offline.card_count; i++) {
        if (strcmp(rt->offline.cards[i].card_uid, card_uid) == 0) {
            rt->offline.cards[i].card_seq = card_seq;
            return true;
        }
    }
    return false;
}

bool hc_access_validate_pins(
    const hc_access_pin_config_t *cfg,
    char *err_buf,
    size_t err_buf_len
) {
    if (!cfg) {
        safe_copy(err_buf, err_buf_len, "null pin config");
        return false;
    }

    const struct {
        const char *name;
        int16_t pin;
        bool active;
    } roles[] = {
        {"rc522_sck", cfg->rc522_sck, true},
        {"rc522_mosi", cfg->rc522_mosi, true},
        {"rc522_miso", cfg->rc522_miso, true},
        {"rc522_cs", cfg->rc522_cs, true},
        {"rc522_rst", cfg->rc522_rst, true},
        {"buzzer", cfg->buzzer, true},
        {"display_sda", cfg->display_sda, cfg->display_type != HC_DISPLAY_NONE},
        {"display_scl", cfg->display_scl, cfg->display_type != HC_DISPLAY_NONE},
    };

    const size_t count = sizeof(roles) / sizeof(roles[0]);
    for (size_t i = 0; i < count; i++) {
        if (!roles[i].active) continue;
        if (roles[i].pin < 0 || roles[i].pin > 48) {
            if (err_buf && err_buf_len > 0) {
                snprintf(err_buf, err_buf_len, "invalid GPIO %d for %s", (int)roles[i].pin, roles[i].name);
            }
            return false;
        }
        for (size_t j = i + 1; j < count; j++) {
            if (!roles[j].active) continue;
            if (roles[i].pin == roles[j].pin) {
                if (err_buf && err_buf_len > 0) {
                    snprintf(
                        err_buf,
                        err_buf_len,
                        "duplicate GPIO %d on %s and %s",
                        (int)roles[i].pin,
                        roles[i].name,
                        roles[j].name
                    );
                }
                return false;
            }
        }
    }

    if (err_buf && err_buf_len > 0) err_buf[0] = '\0';
    return true;
}

bool hc_access_format_uid_bytes(
    const uint8_t *uid_bytes,
    size_t uid_len,
    char *out_str,
    size_t out_cap
) {
    if (!uid_bytes || !out_str || out_cap < 12) {
        if (out_str && out_cap > 0) out_str[0] = '\0';
        return false;
    }
    if (uid_len != 4 && uid_len != 7 && uid_len != 10) {
        out_str[0] = '\0';
        return false;
    }

    bool all_zero = true;
    bool all_ff = true;
    for (size_t i = 0; i < uid_len; i++) {
        if (uid_bytes[i] != 0x00) all_zero = false;
        if (uid_bytes[i] != 0xFF) all_ff = false;
    }
    if (all_zero || all_ff) {
        out_str[0] = '\0';
        return false;
    }

    size_t needed = uid_len * 3; // "AA:BB:CC:DD\0"
    if (out_cap < needed) {
        out_str[0] = '\0';
        return false;
    }

    size_t pos = 0;
    for (size_t i = 0; i < uid_len; i++) {
        int written = snprintf(
            out_str + pos,
            out_cap - pos,
            (i + 1 < uid_len) ? "%02X:" : "%02X",
            uid_bytes[i]
        );
        if (written < 0) {
            out_str[0] = '\0';
            return false;
        }
        pos += (size_t)written;
    }
    return true;
}

static void refresh_idle_screen(
    hc_access_runtime_t *rt,
    bool paired,
    bool wifi_connected,
    bool mqtt_connected
) {
    if (!rt) return;
    if (rt->enroll_active) {
        safe_copy(rt->display_line1, sizeof(rt->display_line1), "Register Card");
        safe_copy(
            rt->display_line2,
            sizeof(rt->display_line2),
            rt->enroll_label[0] ? rt->enroll_label : "Tap Badge Now"
        );
        return;
    }
    if (!paired) {
        safe_copy(rt->display_line1, sizeof(rt->display_line1), "Attendly Setup");
        safe_copy(rt->display_line2, sizeof(rt->display_line2), "Awaiting Pair");
        return;
    }
    if (!wifi_connected || !mqtt_connected) {
        safe_copy(rt->display_line1, sizeof(rt->display_line1), "Attendly Offline");
        safe_copy(
            rt->display_line2,
            sizeof(rt->display_line2),
            !wifi_connected ? "No Wi-Fi Link" : "Reconnecting..."
        );
        return;
    }
    if (!rt->configured) {
        safe_copy(rt->display_line1, sizeof(rt->display_line1), "Attendly Online");
        safe_copy(rt->display_line2, sizeof(rt->display_line2), "Syncing Pins...");
        return;
    }
    safe_copy(rt->display_line1, sizeof(rt->display_line1), "Attendly Ready");
    safe_copy(rt->display_line2, sizeof(rt->display_line2), "Tap RFID Card");
}

void hc_access_runtime_init(hc_access_runtime_t *rt, uint32_t boot_session_id) {
    if (!rt) return;
    memset(rt, 0, sizeof(*rt));
    hc_access_pin_config_defaults(&rt->pins);
    rt->boot_session_id = boot_session_id;
    safe_copy(rt->project_slug, sizeof(rt->project_slug), "attendly");
    refresh_idle_screen(rt, false, false, false);
}

void hc_access_start_enrollment(
    hc_access_runtime_t *rt,
    const char *session_id,
    const char *employee_label,
    uint32_t now_ms,
    uint32_t ttl_ms
) {
    if (!rt || !session_id || session_id[0] == '\0') return;
    rt->enroll_active = true;
    safe_copy(rt->enroll_session_id, sizeof(rt->enroll_session_id), session_id);
    safe_copy(
        rt->enroll_label,
        sizeof(rt->enroll_label),
        (employee_label && employee_label[0]) ? employee_label : "Tap Badge Now"
    );
    uint32_t bounded_ttl = (ttl_ms >= 5000U && ttl_ms <= 300000U) ? ttl_ms : 60000U;
    rt->enroll_expires_ms = now_ms + bounded_ttl;
    rt->has_transient_message = false;
    // Allow immediate tap during enrollment even if the card was tapped moments ago
    rt->has_last_uid = false;
    safe_copy(rt->display_line1, sizeof(rt->display_line1), "Register Card");
    safe_copy(rt->display_line2, sizeof(rt->display_line2), rt->enroll_label);
}

void hc_access_cancel_enrollment(hc_access_runtime_t *rt) {
    if (!rt) return;
    rt->enroll_active = false;
    rt->enroll_session_id[0] = '\0';
    rt->enroll_label[0] = '\0';
    rt->enroll_expires_ms = 0;
}

void hc_access_on_raw_uid(
    hc_access_runtime_t *rt,
    const uint8_t *uid_bytes,
    size_t uid_len,
    uint32_t now_ms,
    bool paired,
    bool wifi_connected,
    bool cloud_reachable,
    hc_access_scan_decision_t *out
) {
    if (!out) return;
    memset(out, 0, sizeof(*out));

    if (!rt) {
        out->action = HC_ACCESS_SCAN_INVALID_UID;
        return;
    }

    if (!hc_access_format_uid_bytes(uid_bytes, uid_len, out->formatted_uid, sizeof(out->formatted_uid))) {
        out->action = HC_ACCESS_SCAN_INVALID_UID;
        return;
    }

    uint32_t debounce_ms = rt->pins.debounce_ms >= 1000U ? rt->pins.debounce_ms : HC_ACCESS_DEFAULT_DEBOUNCE_MS;

    // Suppress rapid RF re-reads of the same physical card or while an identical request is in-flight
    if (rt->awaiting_backend && strcmp(rt->pending_uid, out->formatted_uid) == 0) {
        out->action = HC_ACCESS_SCAN_IGNORE_DEBOUNCE;
        return;
    }
    if (rt->has_last_uid &&
        strcmp(rt->last_uid, out->formatted_uid) == 0 &&
        !elapsed_at_least(now_ms, rt->last_uid_ms, debounce_ms)) {
        out->action = HC_ACCESS_SCAN_IGNORE_DEBOUNCE;
        return;
    }

    rt->has_last_uid = true;
    safe_copy(rt->last_uid, sizeof(rt->last_uid), out->formatted_uid);
    rt->last_uid_ms = now_ms;

    /* --- Offline path ----------------------------------------------------
     *
     * An earlier revision rejected every tap whenever the uplink was down
     * ("Terminal Offline / Scan Not Saved"). That is not offline-first: a Wi-Fi
     * wobble at 09:00 lost the morning's attendance outright. The board now
     * judges the tap locally with the cached policy, using the same engine the
     * Worker runs, and queues the result for upload. The rules are strict:
     *
     *   - only cards in the last synced authorisation cache are accepted, and
     *     only while that cache is inside its configured freshness window;
     *   - nothing is queued for an unknown, deactivated or expired card;
     *   - no enrollment, activation, deactivation or policy change is ever
     *     performed offline - those need the Worker;
     *   - the decision is identified as offline with an untrusted-clock flag so
     *     the Worker can mark it for review rather than invent a timestamp.
     *
     * When the cache is missing or stale the tap is *refused with a specific
     * message* rather than silently accepted: the reader tells the operator
     * why, which is the difference between a safe failure and a mystery.
     */
    if (!paired || !wifi_connected || !cloud_reachable) {
        /* Enrollment taps are card management and must never happen offline:
         * the Worker owns the session and the uniqueness checks. */
        if (rt->enroll_active) {
            out->action = HC_ACCESS_SCAN_OFFLINE_REJECT;
            out->immediate_buzzer = HC_BUZZER_ERROR_REJECTED;
            safe_copy(out->line1, sizeof(out->line1), "Enroll Needs Cloud");
            safe_copy(out->line2, sizeof(out->line2), "Reconnect First");
            safe_copy(rt->display_line1, sizeof(rt->display_line1), out->line1);
            safe_copy(rt->display_line2, sizeof(rt->display_line2), out->line2);
            rt->has_transient_message = true;
            rt->message_until_ms = now_ms + 4000U;
            return;
        }

        const int64_t now_epoch_s = rt->offline_clock_epoch_s;

        if (!rt->offline.valid || rt->offline.card_count == 0) {
            out->action = HC_ACCESS_SCAN_OFFLINE_REJECT;
            out->immediate_buzzer = HC_BUZZER_OFFLINE_ERR;
            safe_copy(out->line1, sizeof(out->line1), "Offline: No Cache");
            safe_copy(out->line2, sizeof(out->line2), "Reconnect Reader");
            safe_copy(rt->display_line1, sizeof(rt->display_line1), out->line1);
            safe_copy(rt->display_line2, sizeof(rt->display_line2), out->line2);
            rt->has_transient_message = true;
            rt->message_until_ms = now_ms + 4000U;
            return;
        }

        if (!hc_access_offline_cache_usable(rt, now_epoch_s)) {
            out->action = HC_ACCESS_SCAN_OFFLINE_REJECT;
            out->immediate_buzzer = HC_BUZZER_OFFLINE_ERR;
            safe_copy(out->line1, sizeof(out->line1), "Auth Cache Stale");
            safe_copy(out->line2, sizeof(out->line2), "Reconnect Reader");
            safe_copy(rt->display_line1, sizeof(rt->display_line1), out->line1);
            safe_copy(rt->display_line2, sizeof(rt->display_line2), out->line2);
            rt->has_transient_message = true;
            rt->message_until_ms = now_ms + 4000U;
            return;
        }

        const hc_access_cached_card_t *cached =
            hc_access_offline_lookup(rt, out->formatted_uid);
        if (!cached) {
            out->action = HC_ACCESS_SCAN_OFFLINE_REJECT;
            out->immediate_buzzer = HC_BUZZER_ERROR_REJECTED;
            safe_copy(out->line1, sizeof(out->line1), "Not Authorised");
            safe_copy(out->line2, sizeof(out->line2), "Offline Check");
            safe_copy(rt->display_line1, sizeof(rt->display_line1), out->line1);
            safe_copy(rt->display_line2, sizeof(rt->display_line2), out->line2);
            rt->has_transient_message = true;
            rt->message_until_ms = now_ms + 3000U;
            return;
        }

        /* Clock trust: the Worker is the only thing that can prove the time.
         * Before the first successful sync (or after a reboot with no RTC) the
         * board knows the *sequence* of taps but not when they happened. It
         * still records them - losing attendance is worse - and marks the event
         * untrusted so the Worker flags it for review instead of inventing a
         * timestamp. */
        hc_policy_scan_input_t pin;
        memset(&pin, 0, sizeof(pin));
        pin.now_epoch_s = now_epoch_s;
        pin.local_minutes_of_day = rt->offline_local_minutes_of_day;
        pin.iso_weekday = rt->offline_iso_weekday;
        safe_copy(pin.local_time_label, sizeof(pin.local_time_label),
                  rt->offline_local_time_label);
        pin.daily.exists = rt->offline_daily_exists;
        pin.daily.first_check_in_epoch_s = rt->offline_daily_first_check_in_epoch_s;
        pin.daily.has_check_out = rt->offline_daily_has_check_out;
        pin.daily.last_check_out_epoch_s = rt->offline_daily_last_check_out_epoch_s;
        pin.last_card_event_epoch_s = rt->offline_last_card_event_epoch_s;

        hc_policy_decision_t decision;
        memset(&decision, 0, sizeof(decision));
        hc_policy_evaluate(&rt->offline.policy, &pin, cached->display_name, &decision);

        rt->event_seq += 1U;
        snprintf(out->event_id, sizeof(out->event_id), "%08lx-%lu-%lu",
                 (unsigned long)rt->boot_session_id, (unsigned long)rt->event_seq,
                 (unsigned long)now_ms);

        if (!decision.accepted) {
            out->action = HC_ACCESS_SCAN_OFFLINE_REJECT;
            out->immediate_buzzer = HC_BUZZER_ERROR_REJECTED;
            safe_copy(out->line1, sizeof(out->line1), decision.display_line1);
            safe_copy(out->line2, sizeof(out->line2), decision.display_line2);
            safe_copy(rt->display_line1, sizeof(rt->display_line1), decision.display_line1);
            safe_copy(rt->display_line2, sizeof(rt->display_line2), decision.display_line2);
            rt->has_transient_message = true;
            rt->message_until_ms = now_ms + 3000U;
            /* Expose the local verdict so the caller can log it and so a
             * rejection is never uploaded as an attendance record. */
            out->offline_event = decision.event;
            out->offline_reason = decision.reason;
            out->offline_clock_trusted = rt->offline_clock_trusted;
            out->offline_policy_version = rt->offline.policy.policy_version;
            return;
        }

        /* Accepted locally: the caller must enqueue this record and upload it
         * when connectivity returns. The display shows the same words the
         * Worker would have produced. */
        out->action = HC_ACCESS_SCAN_QUEUE_OFFLINE;
        out->immediate_buzzer = decision.event == HC_POLICY_EVENT_CHECK_OUT
                                    ? HC_BUZZER_SUCCESS_OUT
                                    : (decision.event == HC_POLICY_EVENT_LATE_CHECK_IN
                                           ? HC_BUZZER_SUCCESS_LATE
                                           : HC_BUZZER_SUCCESS_IN);
        safe_copy(out->line1, sizeof(out->line1), decision.display_line1);
        safe_copy(out->line2, sizeof(out->line2), decision.display_line2);
        safe_copy(rt->display_line1, sizeof(rt->display_line1), decision.display_line1);
        safe_copy(rt->display_line2, sizeof(rt->display_line2), decision.display_line2);
        rt->has_transient_message = true;
        rt->message_until_ms = now_ms + 3000U;

        out->offline_event = decision.event;
        out->offline_reason = decision.reason;
        out->offline_clock_trusted = rt->offline_clock_trusted;
        out->offline_policy_version = rt->offline.policy.policy_version;

        /* Keep the local daily state in step so a second tap in the same
         * offline window takes the check-out branch instead of checking in
         * again. */
        if (decision.event == HC_POLICY_EVENT_CHECK_IN ||
            decision.event == HC_POLICY_EVENT_LATE_CHECK_IN) {
            rt->offline_daily_exists = true;
            rt->offline_daily_first_check_in_epoch_s = now_epoch_s;
            rt->offline_daily_has_check_out = false;
            rt->offline_daily_last_check_out_epoch_s = 0;
        } else if (decision.event == HC_POLICY_EVENT_CHECK_OUT) {
            rt->offline_daily_has_check_out = true;
            rt->offline_daily_last_check_out_epoch_s = now_epoch_s;
        }
        rt->offline_last_card_event_epoch_s = now_epoch_s;
        return;
    }

    if (!rt->configured) {
        out->action = HC_ACCESS_SCAN_UNCONFIGURED_REJECT;
        out->immediate_buzzer = HC_BUZZER_OFFLINE_ERR;
        safe_copy(out->line1, sizeof(out->line1), "Setup Incomplete");
        safe_copy(out->line2, sizeof(out->line2), "Syncing Project");
        safe_copy(rt->display_line1, sizeof(rt->display_line1), out->line1);
        safe_copy(rt->display_line2, sizeof(rt->display_line2), out->line2);
        rt->has_transient_message = true;
        rt->message_until_ms = now_ms + 3000U;
        return;
    }

    rt->event_seq += 1U;
    snprintf(
        out->event_id,
        sizeof(out->event_id),
        "%08lx-%lu-%lu",
        (unsigned long)rt->boot_session_id,
        (unsigned long)rt->event_seq,
        (unsigned long)now_ms
    );

    out->action = HC_ACCESS_SCAN_SEND_TO_BACKEND;
    out->immediate_buzzer = HC_BUZZER_SCAN_READ;
    out->is_enrollment_scan = rt->enroll_active;
    if (rt->enroll_active) {
        safe_copy(out->enroll_session_id, sizeof(out->enroll_session_id), rt->enroll_session_id);
        safe_copy(out->line1, sizeof(out->line1), "Registering...");
    } else {
        safe_copy(out->line1, sizeof(out->line1), "Verifying Card");
    }
    safe_copy(out->line2, sizeof(out->line2), out->formatted_uid);

    rt->awaiting_backend = true;
    safe_copy(rt->pending_event_id, sizeof(rt->pending_event_id), out->event_id);
    safe_copy(rt->pending_uid, sizeof(rt->pending_uid), out->formatted_uid);
    rt->pending_started_ms = now_ms;
    safe_copy(rt->display_line1, sizeof(rt->display_line1), out->line1);
    safe_copy(rt->display_line2, sizeof(rt->display_line2), out->line2);
    rt->has_transient_message = true;
    rt->message_until_ms = now_ms + HC_ACCESS_CONFIRM_TIMEOUT_MS;
}

hc_buzzer_pattern_t hc_access_tone_from_name(const char *name, bool accepted) {
    if (name) {
        if (strcmp(name, "success_in") == 0) return HC_BUZZER_SUCCESS_IN;
        if (strcmp(name, "success_late") == 0) return HC_BUZZER_SUCCESS_LATE;
        if (strcmp(name, "success_out") == 0) return HC_BUZZER_SUCCESS_OUT;
        if (strcmp(name, "enrolled") == 0) return HC_BUZZER_ENROLLED;
        /* Live-enrollment detection: a short read-blip that deliberately does
         * NOT end enrollment mode — only the "enrolled" tone (sent after Save
         * Card) or cancel/timeout does that. */
        if (strcmp(name, "detected") == 0) return HC_BUZZER_SCAN_READ;
        if (strcmp(name, "warn_duplicate") == 0) return HC_BUZZER_WARN_DUPLICATE;
        if (strcmp(name, "error_rejected") == 0) return HC_BUZZER_ERROR_REJECTED;
        if (strcmp(name, "offline") == 0) return HC_BUZZER_OFFLINE_ERR;
    }
    return accepted ? HC_BUZZER_SUCCESS_IN : HC_BUZZER_ERROR_REJECTED;
}

bool hc_access_on_backend_result(
    hc_access_runtime_t *rt,
    const char *event_id,
    bool accepted,
    const char *tone_name,
    const char *line1,
    const char *line2,
    uint32_t now_ms,
    hc_buzzer_pattern_t *out_buzzer
) {
    if (!rt) return false;

    // Deduplicate when both MQTT scan_result and HTTPS response arrive for the same event_id
    if (event_id && event_id[0] != '\0') {
        if (!rt->awaiting_backend || strcmp(rt->pending_event_id, event_id) != 0) {
            return false;
        }
    } else if (!rt->awaiting_backend) {
        return false;
    }

    rt->awaiting_backend = false;
    rt->pending_event_id[0] = '\0';
    rt->pending_uid[0] = '\0';

    if (rt->enroll_active && tone_name && strcmp(tone_name, "enrolled") == 0 && accepted) {
        hc_access_cancel_enrollment(rt);
    }

    hc_buzzer_pattern_t tone = hc_access_tone_from_name(tone_name, accepted);
    if (out_buzzer) *out_buzzer = tone;

    safe_copy(
        rt->display_line1,
        sizeof(rt->display_line1),
        (line1 && line1[0]) ? line1 : (accepted ? "Verified" : "Access Denied")
    );
    safe_copy(
        rt->display_line2,
        sizeof(rt->display_line2),
        (line2 && line2[0]) ? line2 : (accepted ? "Recorded" : "Card Rejected")
    );
    rt->has_transient_message = true;
    rt->message_until_ms = now_ms + 3500U;
    return true;
}

hc_buzzer_pattern_t hc_access_tick(
    hc_access_runtime_t *rt,
    uint32_t now_ms,
    bool paired,
    bool wifi_connected,
    bool mqtt_connected
) {
    if (!rt) return HC_BUZZER_NONE;

    if (rt->enroll_active && elapsed_at_least(now_ms, rt->enroll_expires_ms, 0) &&
        (int32_t)(now_ms - rt->enroll_expires_ms) >= 0) {
        hc_access_cancel_enrollment(rt);
    }

    if (rt->awaiting_backend &&
        elapsed_at_least(now_ms, rt->pending_started_ms, HC_ACCESS_CONFIRM_TIMEOUT_MS)) {
        rt->awaiting_backend = false;
        rt->pending_event_id[0] = '\0';
        rt->pending_uid[0] = '\0';
        safe_copy(rt->display_line1, sizeof(rt->display_line1), "Verify Timeout");
        safe_copy(rt->display_line2, sizeof(rt->display_line2), "Tap Card Again");
        rt->has_transient_message = true;
        rt->message_until_ms = now_ms + 3000U;
        return HC_BUZZER_OFFLINE_ERR;
    }

    if (rt->has_transient_message && (int32_t)(now_ms - rt->message_until_ms) >= 0) {
        rt->has_transient_message = false;
    }

    if (!rt->has_transient_message && !rt->awaiting_backend) {
        refresh_idle_screen(rt, paired, wifi_connected, mqtt_connected);
    }

    return HC_BUZZER_NONE;
}

void hc_access_build_buzzer_plan(hc_buzzer_pattern_t pattern, hc_buzzer_plan_t *out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));

    switch (pattern) {
        case HC_BUZZER_BOOT_READY:
            out->step_count = 2;
            out->steps[0] = (hc_buzzer_step_t){1760, 70, 40};
            out->steps[1] = (hc_buzzer_step_t){2349, 90, 0};
            break;
        case HC_BUZZER_SCAN_READ:
            out->step_count = 1;
            out->steps[0] = (hc_buzzer_step_t){2400, 45, 0};
            break;
        case HC_BUZZER_SUCCESS_IN:
            out->step_count = 2;
            out->steps[0] = (hc_buzzer_step_t){2093, 85, 35};
            out->steps[1] = (hc_buzzer_step_t){2637, 130, 0};
            break;
        case HC_BUZZER_SUCCESS_LATE:
            out->step_count = 3;
            out->steps[0] = (hc_buzzer_step_t){1975, 80, 35};
            out->steps[1] = (hc_buzzer_step_t){1975, 80, 35};
            out->steps[2] = (hc_buzzer_step_t){2349, 110, 0};
            break;
        case HC_BUZZER_SUCCESS_OUT:
            out->step_count = 2;
            out->steps[0] = (hc_buzzer_step_t){2637, 85, 35};
            out->steps[1] = (hc_buzzer_step_t){2093, 130, 0};
            break;
        case HC_BUZZER_ENROLLED:
            out->step_count = 3;
            out->steps[0] = (hc_buzzer_step_t){1760, 70, 30};
            out->steps[1] = (hc_buzzer_step_t){2217, 70, 30};
            out->steps[2] = (hc_buzzer_step_t){2637, 140, 0};
            break;
        case HC_BUZZER_WARN_DUPLICATE:
            out->step_count = 2;
            out->steps[0] = (hc_buzzer_step_t){1200, 90, 50};
            out->steps[1] = (hc_buzzer_step_t){1200, 90, 0};
            break;
        case HC_BUZZER_ERROR_REJECTED:
            out->step_count = 2;
            out->steps[0] = (hc_buzzer_step_t){520, 180, 60};
            out->steps[1] = (hc_buzzer_step_t){420, 240, 0};
            break;
        case HC_BUZZER_OFFLINE_ERR:
            out->step_count = 3;
            out->steps[0] = (hc_buzzer_step_t){440, 130, 50};
            out->steps[1] = (hc_buzzer_step_t){440, 130, 50};
            out->steps[2] = (hc_buzzer_step_t){370, 200, 0};
            break;
        case HC_BUZZER_NONE:
        default:
            out->step_count = 0;
            break;
    }
}
