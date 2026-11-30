#include "pairing_logic.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ------------------------------------------------------------------------- */
/* Small helpers                                                             */
/* ------------------------------------------------------------------------- */

static void safe_copy(char *dst, size_t cap, const char *src) {
    if (!dst || cap == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t len = strlen(src);
    if (len >= cap) len = cap - 1;
    memcpy(dst, src, len);
    dst[len] = '\0';
}

static const char *skip_ws(const char *p) {
    while (p && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
    return p;
}

/** `p` points at the opening quote; returns the position just past the close. */
static const char *skip_string_raw(const char *p) {
    if (!p || *p != '"') return NULL;
    p++;
    while (*p) {
        if (*p == '\\') {
            if (!p[1]) return NULL;
            p += 2;
            continue;
        }
        if (*p == '"') return p + 1;
        p++;
    }
    return NULL;
}

/** Skips any JSON value (string, literal, number, object or array). */
static const char *skip_value(const char *p) {
    p = skip_ws(p);
    if (!p || !*p) return NULL;

    if (*p == '"') return skip_string_raw(p);

    if (*p == '{' || *p == '[') {
        int depth = 0;
        while (*p) {
            if (*p == '"') {
                p = skip_string_raw(p);
                if (!p) return NULL;
                continue;
            }
            if (*p == '{' || *p == '[') {
                depth++;
                p++;
                continue;
            }
            if (*p == '}' || *p == ']') {
                depth--;
                p++;
                if (depth == 0) return p;
                continue;
            }
            p++;
        }
        return NULL;
    }

    /* Literal or number: runs until a structural delimiter. */
    while (*p && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\t' &&
           *p != '\n' && *p != '\r') {
        p++;
    }
    return p;
}

static int hex_digit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/**
 * Decodes a JSON string body into `out`.
 *
 * Escapes are decoded; a `\uXXXX` escape that is not plain ASCII becomes '?'.
 * Truncation is reported explicitly instead of silently chopping the value.
 */
static const char *decode_string(
    const char *p,
    char *out,
    size_t out_cap,
    bool *out_truncated
) {
    if (out_truncated) *out_truncated = false;
    if (!p || *p != '"') return NULL;
    p++;

    size_t o = 0;
    while (*p) {
        char c = *p;
        if (c == '"') {
            if (out && out_cap > 0) out[o < out_cap ? o : out_cap - 1] = '\0';
            return p + 1;
        }
        if (c == '\\') {
            char esc = p[1];
            if (!esc) return NULL;
            switch (esc) {
                case '"': c = '"'; p += 2; break;
                case '\\': c = '\\'; p += 2; break;
                case '/': c = '/'; p += 2; break;
                case 'b': c = '\b'; p += 2; break;
                case 'f': c = '\f'; p += 2; break;
                case 'n': c = '\n'; p += 2; break;
                case 'r': c = '\r'; p += 2; break;
                case 't': c = '\t'; p += 2; break;
                case 'u': {
                    int h0 = hex_digit(p[2]);
                    int h1 = p[2] ? hex_digit(p[3]) : -1;
                    int h2 = p[3] ? hex_digit(p[4]) : -1;
                    int h3 = p[4] ? hex_digit(p[5]) : -1;
                    if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return NULL;
                    int code = (h0 << 12) | (h1 << 8) | (h2 << 4) | h3;
                    c = (code >= 0x20 && code < 0x7F) ? (char)code : '?';
                    p += 6;
                    break;
                }
                default: return NULL;
            }
        } else {
            p++;
        }

        if (out && out_cap > 0) {
            if (o + 1 < out_cap) {
                out[o] = c;
            } else if (out_truncated) {
                *out_truncated = true;
            }
        }
        o++;
    }
    return NULL;
}

/** Copies a bare literal/number token (no quotes) into `out`. */
static const char *decode_token(
    const char *p,
    char *out,
    size_t out_cap,
    bool *out_truncated
) {
    if (out_truncated) *out_truncated = false;
    size_t o = 0;
    while (*p && *p != ',' && *p != '}' && *p != ' ' && *p != '\t' && *p != '\n' &&
           *p != '\r') {
        if (out && out_cap > 0) {
            if (o + 1 < out_cap) {
                out[o] = *p;
            } else if (out_truncated) {
                *out_truncated = true;
            }
        }
        o++;
        p++;
    }
    if (out && out_cap > 0) out[o < out_cap ? o : out_cap - 1] = '\0';
    return p;
}

bool hc_json_get_top_level(
    const char *json,
    const char *key,
    char *out,
    size_t out_cap,
    bool *out_truncated
) {
    if (out_truncated) *out_truncated = false;
    if (out && out_cap > 0) out[0] = '\0';
    if (!json || !key) return false;

    const char *p = skip_ws(json);
    if (!p || *p != '{') return false;
    p++;

    char key_buf[64];
    while (p && *p) {
        p = skip_ws(p);
        if (!p || *p == '}' || *p == '\0') return false;
        if (*p == ',') {
            p++;
            continue;
        }
        if (*p != '"') return false;

        bool key_truncated = false;
        p = decode_string(p, key_buf, sizeof(key_buf), &key_truncated);
        if (!p) return false;

        p = skip_ws(p);
        if (*p != ':') return false;
        p++;

        if (!key_truncated && strcmp(key_buf, key) == 0) {
            const char *v = skip_ws(p);
            if (!v || !*v) return false;
            if (*v == '"') {
                return decode_string(v, out, out_cap, out_truncated) != NULL;
            }
            /* Objects/arrays are not credentials: report "absent". */
            if (*v == '{' || *v == '[') return false;
            return decode_token(v, out, out_cap, out_truncated) != NULL;
        }

        p = skip_value(p);
    }
    return false;
}

bool hc_json_get_top_level_number(const char *json, const char *key, double *out) {
    char buf[48];
    if (!hc_json_get_top_level(json, key, buf, sizeof(buf), NULL)) return false;
    if (buf[0] == '\0') return false;
    char *end = NULL;
    double value = strtod(buf, &end);
    if (!end || *end != '\0') return false;
    if (out) *out = value;
    return true;
}

bool hc_json_get_top_level_bool(const char *json, const char *key, bool *out) {
    char buf[8];
    if (!hc_json_get_top_level(json, key, buf, sizeof(buf), NULL)) return false;
    if (strcmp(buf, "true") == 0) {
        if (out) *out = true;
        return true;
    }
    if (strcmp(buf, "false") == 0) {
        if (out) *out = false;
        return true;
    }
    return false;
}

/* ------------------------------------------------------------------------- */
/* Response parsing                                                          */
/* ------------------------------------------------------------------------- */

static bool copy_required(
    const char *json,
    const char *key,
    char *dst,
    size_t cap,
    hc_pairing_parse_result_t *result,
    char *missing,
    size_t missing_cap
) {
    bool truncated = false;
    if (!hc_json_get_top_level(json, key, dst, cap, &truncated)) {
        if (dst[0] == '\0') {
            if (*result == HC_PAIR_PARSE_OK) {
                *result = HC_PAIR_PARSE_MISSING_FIELD;
                safe_copy(missing, missing_cap, key);
            }
            return false;
        }
    }
    if (truncated) {
        /* A field that does not fit would be stored as a *different* credential
         * (another broker user, another topic). Wipe it as well as failing, so
         * `hc_pairing_credentials_complete` cannot pass on a half-stored value
         * and nothing partial can reach NVS. */
        dst[0] = '\0';
        if (*result == HC_PAIR_PARSE_OK) {
            *result = HC_PAIR_PARSE_TRUNCATED_FIELD;
            safe_copy(missing, missing_cap, key);
        }
        return false;
    }
    if (dst[0] == '\0') {
        if (*result == HC_PAIR_PARSE_OK) {
            *result = HC_PAIR_PARSE_MISSING_FIELD;
            safe_copy(missing, missing_cap, key);
        }
        return false;
    }
    return true;
}

hc_pairing_parse_result_t hc_pairing_parse_response(
    const char *json,
    hc_pairing_credentials_t *out,
    char *out_missing_field,
    size_t out_missing_field_cap
) {
    if (out_missing_field && out_missing_field_cap > 0) out_missing_field[0] = '\0';
    if (!json || !out) return HC_PAIR_PARSE_NOT_JSON;

    memset(out, 0, sizeof(*out));

    /* Cheap structural check so a 200 response carrying an HTML error page is
     * reported as "not JSON" instead of as nine missing fields. */
    const char *p = skip_ws(json);
    if (!p || *p != '{') return HC_PAIR_PARSE_NOT_JSON;

    hc_pairing_parse_result_t result = HC_PAIR_PARSE_OK;

    copy_required(json, "board_instance_id", out->board_instance_id,
                  sizeof(out->board_instance_id), &result, out_missing_field,
                  out_missing_field_cap);
    copy_required(json, "account_id", out->account_id, sizeof(out->account_id),
                  &result, out_missing_field, out_missing_field_cap);
    copy_required(json, "broker_host", out->broker_host, sizeof(out->broker_host),
                  &result, out_missing_field, out_missing_field_cap);

    /* `tls_port` may legitimately arrive as a JSON number or a numeric string
     * (a deployment that stores it as a Worker variable and forwards it
     * verbatim). Both are accepted; anything else is a hard failure, because a
     * silently zero port produces an MQTT URI that can never connect. */
    out->tls_port = 0;
    {
        char port_buf[16];
        bool truncated = false;
        bool present = hc_json_get_top_level(json, "tls_port", port_buf,
                                            sizeof(port_buf), &truncated);
        if (present && !truncated && port_buf[0] != '\0') {
            char *end = NULL;
            long value = strtol(port_buf, &end, 10);
            if (end && *end == '\0' && value > 0 && value <= 65535) {
                out->tls_port = (uint16_t)value;
            } else if (result == HC_PAIR_PARSE_OK) {
                result = HC_PAIR_PARSE_BAD_PORT;
                safe_copy(out_missing_field, out_missing_field_cap, "tls_port");
            }
        } else if (present && result == HC_PAIR_PARSE_OK) {
            result = HC_PAIR_PARSE_BAD_PORT;
            safe_copy(out_missing_field, out_missing_field_cap, "tls_port");
        } else if (!present) {
            /* Absent is not a failure: 8883 is the TLS default every HomecoreOS
             * deployment uses, and an older Worker may omit the field. */
            out->tls_port = HC_PAIR_DEFAULT_TLS_PORT;
        }
    }

    copy_required(json, "mqtt_username", out->mqtt_username,
                  sizeof(out->mqtt_username), &result, out_missing_field,
                  out_missing_field_cap);
    copy_required(json, "mqtt_password", out->mqtt_password,
                  sizeof(out->mqtt_password), &result, out_missing_field,
                  out_missing_field_cap);
    copy_required(json, "mqtt_client_id", out->mqtt_client_id,
                  sizeof(out->mqtt_client_id), &result, out_missing_field,
                  out_missing_field_cap);
    copy_required(json, "topic_prefix", out->topic_prefix,
                  sizeof(out->topic_prefix), &result, out_missing_field,
                  out_missing_field_cap);
    copy_required(json, "device_api_token", out->device_api_token,
                  sizeof(out->device_api_token), &result, out_missing_field,
                  out_missing_field_cap);

    bool recovered = false;
    out->recovered = hc_json_get_top_level_bool(json, "recovered", &recovered) && recovered;

    return result;
}

bool hc_pairing_credentials_complete(const hc_pairing_credentials_t *creds) {
    if (!creds) return false;
    return creds->board_instance_id[0] != '\0' &&
           creds->account_id[0] != '\0' &&
           creds->broker_host[0] != '\0' &&
           creds->tls_port > 0 &&
           creds->mqtt_username[0] != '\0' &&
           creds->mqtt_password[0] != '\0' &&
           creds->mqtt_client_id[0] != '\0' &&
           creds->topic_prefix[0] != '\0' &&
           creds->device_api_token[0] != '\0';
}

const char *hc_pairing_parse_result_name(hc_pairing_parse_result_t result) {
    switch (result) {
        case HC_PAIR_PARSE_OK: return "ok";
        case HC_PAIR_PARSE_NOT_JSON: return "response_not_json";
        case HC_PAIR_PARSE_MISSING_FIELD: return "response_missing_field";
        case HC_PAIR_PARSE_TRUNCATED_FIELD: return "response_truncated_field";
        case HC_PAIR_PARSE_BAD_PORT: return "response_bad_port";
    }
    return "response_invalid";
}

/* ------------------------------------------------------------------------- */
/* Failure handling                                                          */
/* ------------------------------------------------------------------------- */

hc_pairing_failure_class_t hc_pairing_classify_failure(int http_status, const char *reason) {
    /* No HTTP status at all: the request never completed (no link, DNS, TLS,
     * timeout). Nothing about the code is known, so it must be kept. */
    if (http_status <= 0) return HC_PAIR_FAIL_TRANSIENT;

    /* A definitive statement about the code wins over the status class. The
     * Worker answers `code_attempts_exhausted` with 429 (the code has its own
     * attempt budget), and classifying that as "rate limited, keep retrying"
     * would retry a code that can never be accepted again — burning the per-IP
     * limit on top of it. */
    if (reason) {
        if (strcmp(reason, "code_expired") == 0 ||
            strcmp(reason, "code_already_used") == 0 ||
            strcmp(reason, "code_attempts_exhausted") == 0 ||
            strcmp(reason, "invalid_code") == 0 ||
            strcmp(reason, "account_unavailable") == 0 ||
            strcmp(reason, "identity_conflict") == 0 ||
            strcmp(reason, "incompatible_firmware") == 0 ||
            strcmp(reason, "board_resolution_failed") == 0 ||
            strcmp(reason, "target_unavailable") == 0) {
            return HC_PAIR_FAIL_FATAL;
        }
    }

    if (http_status == 429) {
        /* Plain rate limiting (no code verdict): the code is still valid; the
         * board must slow down. */
        return HC_PAIR_FAIL_TRANSIENT;
    }
    if (http_status >= 500) return HC_PAIR_FAIL_TRANSIENT;

    if (reason) {
        if (strcmp(reason, "broker_not_configured") == 0 ||
            strcmp(reason, "broker_provision_failed") == 0 ||
            strcmp(reason, "claim_failed") == 0 ||
            strcmp(reason, "invalid_request") == 0 ||
            strcmp(reason, "physical_confirmation_required") == 0 ||
            strcmp(reason, "identity_proof_required") == 0) {
            /* The board can fix these itself (send the physical proof, retry
             * when the broker is reachable) or the deployment can. */
            return HC_PAIR_FAIL_TRANSIENT;
        }
    }

    /* Any other 4xx: the Worker rejected this request but the board cannot know
     * whether the code survives. Keeping it and retrying with backoff is the
     * safe direction — a valid code that is cleared costs the user a new code,
     * while a dead code that is retried only costs a bounded number of
     * requests. The diagnostics report the raw status and reason either way. */
    return HC_PAIR_FAIL_TRANSIENT;
}

bool hc_pairing_reason_needs_recovery_proof(const char *reason) {
    return reason &&
           (strcmp(reason, "physical_confirmation_required") == 0 ||
            strcmp(reason, "identity_proof_required") == 0);
}

/**
 * Case-insensitive token compare, bounded.
 *
 * Fielded images stored their method through different layers (Kconfig macro,
 * portal form value, console command), so `BOOT_BUTTON` and `boot_button` both
 * exist in the wild. Only ASCII matters here.
 */
static bool token_equals(const char *a, const char *b) {
    if (!a || !b) return false;
    while (*a && *b) {
        char ca = *a;
        char cb = *b;
        if (ca >= 'A' && ca <= 'Z') ca = (char)(ca - 'A' + 'a');
        if (cb >= 'A' && cb <= 'Z') cb = (char)(cb - 'A' + 'a');
        if (ca != cb) return false;
        a++;
        b++;
    }
    return *a == '\0' && *b == '\0';
}

const char *hc_pairing_normalize_recovery_method(const char *stored) {
    if (!stored || stored[0] == '\0') return "local_portal";
    if (token_equals(stored, "button_press")) return "button_press";
    if (token_equals(stored, "local_portal")) return "local_portal";
    if (token_equals(stored, "ble_recovery")) return "ble_recovery";
    if (token_equals(stored, "recovery_console")) return "recovery_console";
    /* Legacy/alias tokens an already-flashed image may have persisted. The
     * Worker's enum has no `boot_button`, so sending it verbatim failed the
     * whole request with a generic validation error. */
    if (token_equals(stored, "boot_button") || token_equals(stored, "boot_btn") ||
        token_equals(stored, "boot") || token_equals(stored, "button") ||
        token_equals(stored, "recovery_button")) {
        return "button_press";
    }
    if (token_equals(stored, "portal") || token_equals(stored, "softap") ||
        token_equals(stored, "wifi_portal")) {
        return "local_portal";
    }
    if (token_equals(stored, "ble")) return "ble_recovery";
    if (token_equals(stored, "console") || token_equals(stored, "usb")) {
        return "recovery_console";
    }
    return "local_portal";
}

const char *hc_pairing_failure_stage(int http_status, const char *reason) {
    if (http_status <= 0) return "pairing_request_failed";
    if (reason) {
        if (strcmp(reason, "broker_not_configured") == 0) return "broker_not_configured";
        if (strcmp(reason, "broker_provision_failed") == 0) return "broker_provision_failed";
        if (strcmp(reason, "physical_confirmation_required") == 0) return "recovery_proof_required";
        if (strcmp(reason, "identity_proof_required") == 0) return "identity_proof_required";
        if (strcmp(reason, "identity_conflict") == 0) return "identity_conflict";
        if (strcmp(reason, "incompatible_firmware") == 0) return "firmware_mismatch";
        if (strcmp(reason, "code_expired") == 0) return "pairing_code_expired";
        if (strcmp(reason, "code_already_used") == 0) return "pairing_code_used";
        if (strcmp(reason, "code_attempts_exhausted") == 0) return "pairing_code_exhausted";
        if (strcmp(reason, "invalid_code") == 0) return "pairing_code_invalid";
        if (strcmp(reason, "account_unavailable") == 0) return "account_inactive";
        if (strcmp(reason, "target_unavailable") == 0) return "board_record_missing";
        if (strcmp(reason, "board_resolution_failed") == 0) return "board_identity_conflict";
        if (strcmp(reason, "rate_limited") == 0) return "pairing_rate_limited";
        if (strcmp(reason, "claim_failed") == 0) return "pairing_store_unavailable";
        if (strcmp(reason, "invalid_request") == 0) return "pairing_request_invalid";
    }
    if (http_status == 429) return "pairing_rate_limited";
    if (http_status >= 500) return "worker_unavailable";
    if (http_status == 401 || http_status == 403) return "pairing_rejected";
    return "pairing_rejected";
}

uint32_t hc_pairing_backoff_ms(uint32_t attempt) {
    /* Attempt 1 waits 5 s, then 10, 20, 40 and 60 s, and never longer.
     * Counting from 0 is treated as the first attempt, so a caller that passes
     * an unprepared counter cannot produce a zero delay (a retry storm). */
    const uint32_t index = attempt == 0 ? 0 : (attempt - 1);
    const uint32_t shift = index > 4 ? 4 : index;
    uint32_t delay = 5000U << shift;
    if (delay > 60000U) delay = 60000U;
    return delay;
}
