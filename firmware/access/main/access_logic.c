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

    // Truthful offline behavior: NEVER pretend attendance was recorded without live cloud verification
    if (!paired || !wifi_connected || !cloud_reachable) {
        out->action = HC_ACCESS_SCAN_OFFLINE_REJECT;
        out->immediate_buzzer = HC_BUZZER_OFFLINE_ERR;
        safe_copy(out->line1, sizeof(out->line1), "Terminal Offline");
        safe_copy(out->line2, sizeof(out->line2), "Scan Not Saved");
        safe_copy(rt->display_line1, sizeof(rt->display_line1), out->line1);
        safe_copy(rt->display_line2, sizeof(rt->display_line2), out->line2);
        rt->has_transient_message = true;
        rt->message_until_ms = now_ms + 3000U;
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
