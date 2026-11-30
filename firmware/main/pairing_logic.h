#pragma once

/**
 * Pairing protocol rules, with no ESP-IDF dependency.
 *
 * The pairing client and the Worker have to agree on three things that are easy
 * to get subtly wrong and impossible to debug from a board's UART:
 *
 *   1. the *response schema* — every field the board needs to open a TLS MQTT
 *      session (board id, account id, broker host, TLS port, username,
 *      password, client id, topic prefix, device API token);
 *   2. the *failure class* — whether a rejection is worth retrying with the same
 *      code or whether the code is dead and the user must generate a new one;
 *   3. the *recovery proof* — which physical-confirmation token the Worker
 *      accepts, and when one has to be sent at all.
 *
 * Keeping those rules here (instead of inline in `pairing_client.c`) is what
 * lets them be tested on a host and reused by both the BLE and the local-portal
 * provisioning paths.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Field capacities. They must match `homecore_config_t` exactly. */
#define HC_PAIR_BOARD_ID_CAP 48
#define HC_PAIR_ACCOUNT_ID_CAP 48
#define HC_PAIR_BROKER_HOST_CAP 128
#define HC_PAIR_MQTT_USER_CAP 96
#define HC_PAIR_MQTT_PASS_CAP 128
#define HC_PAIR_MQTT_CLIENT_CAP 96
#define HC_PAIR_TOPIC_PREFIX_CAP 160
#define HC_PAIR_DEVICE_TOKEN_CAP 128

/** Port used when the Worker omits `tls_port`. Never 0: a 0 port cannot dial. */
#define HC_PAIR_DEFAULT_TLS_PORT 8883

typedef enum {
    HC_PAIR_PARSE_OK = 0,
    HC_PAIR_PARSE_NOT_JSON,
    /** A required key was absent (or empty). `missing_field` names it. */
    HC_PAIR_PARSE_MISSING_FIELD,
    /**
     * A value did not fit its field. Storing the truncated head would produce a
     * board that looks paired and can never authenticate, so this is a failure.
     */
    HC_PAIR_PARSE_TRUNCATED_FIELD,
    /** `tls_port` was present but not a usable TCP port. */
    HC_PAIR_PARSE_BAD_PORT,
} hc_pairing_parse_result_t;

/** Everything pairing must return before the board may call itself paired. */
typedef struct {
    char board_instance_id[HC_PAIR_BOARD_ID_CAP];
    char account_id[HC_PAIR_ACCOUNT_ID_CAP];
    char broker_host[HC_PAIR_BROKER_HOST_CAP];
    uint16_t tls_port;
    char mqtt_username[HC_PAIR_MQTT_USER_CAP];
    char mqtt_password[HC_PAIR_MQTT_PASS_CAP];
    char mqtt_client_id[HC_PAIR_MQTT_CLIENT_CAP];
    char topic_prefix[HC_PAIR_TOPIC_PREFIX_CAP];
    char device_api_token[HC_PAIR_DEVICE_TOKEN_CAP];
    /** `recovered` from the response; true for an account re-pair. */
    bool recovered;
} hc_pairing_credentials_t;

/**
 * Parses a `/api/device/pair` (or `/recover-pair`) response body.
 *
 * Only top-level keys are read, so the nested configuration snapshot can never
 * be mistaken for a credential. `out_missing_field` receives the name of the
 * first field that was missing, empty or truncated, which is what the recovery
 * page and the BLE status show instead of a generic failure.
 */
hc_pairing_parse_result_t hc_pairing_parse_response(
    const char *json,
    hc_pairing_credentials_t *out,
    char *out_missing_field,
    size_t out_missing_field_cap
);

/** True when every field needed for MQTT + HTTPS is present. */
bool hc_pairing_credentials_complete(const hc_pairing_credentials_t *creds);

/** Stable token for a parse failure, for the status/diagnostics payloads. */
const char *hc_pairing_parse_result_name(hc_pairing_parse_result_t result);

/* ------------------------------------------------------------------------- */
/* Failure handling                                                          */
/* ------------------------------------------------------------------------- */

typedef enum {
    /**
     * The attempt could succeed unchanged: no network yet, Worker 5xx, broker
     * unreachable, timeout. The code MUST be kept so the board can retry.
     */
    HC_PAIR_FAIL_TRANSIENT = 0,
    /**
     * The Worker gave a definitive answer about this code or this board
     * (expired, already used, invalid, attempts exhausted, identity conflict,
     * wrong firmware family, inactive account). Retrying the same code is
     * pointless: clear it and ask the user for a new one.
     */
    HC_PAIR_FAIL_FATAL,
} hc_pairing_failure_class_t;

hc_pairing_failure_class_t hc_pairing_classify_failure(
    int http_status,
    const char *reason
);

/** True only for the reason the Worker uses when it needs physical proof. */
bool hc_pairing_reason_needs_recovery_proof(const char *reason);

/**
 * Maps whatever a transport/local page stored to a token the Worker's
 * `physicalConfirmationMethod` enum accepts.
 *
 * Older HomecoreOS-Access images stored `boot_button`, which the Worker rejects
 * as a whole-request validation error. That alias is translated here so a board
 * already in the field can pair without a reflash.
 */
const char *hc_pairing_normalize_recovery_method(const char *stored);

/**
 * A short stage name for a failed attempt. `stage` tokens are stable and safe
 * to show: they never include a code, token or password.
 */
const char *hc_pairing_failure_stage(int http_status, const char *reason);

/**
 * Exponential backoff for repeated pairing attempts, in milliseconds.
 * Bounded so a board with an unsaved code never hammers the Worker.
 */
uint32_t hc_pairing_backoff_ms(uint32_t attempt);

/** Attempts after which a transient failure stops being retried silently. */
#define HC_PAIR_MAX_SUSTAINED_ATTEMPTS 12U

/* ------------------------------------------------------------------------- */
/* Minimal top-level JSON reader (shared with the heartbeat/portal replies)   */
/* ------------------------------------------------------------------------- */

/**
 * Reads a top-level string or number from a JSON object.
 *
 * Returns true when the key exists. `out` receives the unescaped text (numbers
 * are rendered as-is). When the value is longer than `out_cap - 1`,
 * `*out_truncated` is set and the head is still written, so a caller can turn a
 * silent truncation into a hard failure.
 */
bool hc_json_get_top_level(
    const char *json,
    const char *key,
    char *out,
    size_t out_cap,
    bool *out_truncated
);

/** Reads a top-level number. Returns false when absent or non-numeric. */
bool hc_json_get_top_level_number(const char *json, const char *key, double *out);

/** Reads a top-level boolean. Returns false when absent or non-boolean. */
bool hc_json_get_top_level_bool(const char *json, const char *key, bool *out);

#ifdef __cplusplus
}
#endif
