/*
 * Host tests for the pairing protocol rules (firmware/main/pairing_logic.c).
 *
 * These are the rules that decide whether a board keeps or discards a pairing
 * code, which credentials it is allowed to store, and which failure stage the
 * web console and the local page are shown. Each case below corresponds to a
 * real Step 4 failure mode:
 *
 *   - a response field the board could not store (truncated) => hard failure
 *     instead of a permanently unauthenticated "paired" board;
 *   - a missing `tls_port` => 8883 instead of port 0;
 *   - a Worker 5xx / timeout / unconfigured broker => keep the code;
 *   - an expired/consumed code or an identity conflict => clear the code;
 *   - `boot_button` => the token the Worker actually accepts;
 *   - every diagnostic is a stable stage token with no secret in it.
 */

#include <stdio.h>
#include <string.h>

#include "../main/pairing_logic.h"

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond)                                                              \
    do {                                                                         \
        g_checks++;                                                              \
        if (!(cond)) {                                                           \
            g_failures++;                                                        \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);      \
        }                                                                        \
    } while (0)

#define CHECK_STR_EQ(actual, expected)                                           \
    do {                                                                         \
        g_checks++;                                                              \
        if (strcmp((actual), (expected)) != 0) {                                  \
            g_failures++;                                                        \
            fprintf(stderr, "FAIL %s:%d: expected \"%s\", got \"%s\"\n",          \
                    __FILE__, __LINE__, (expected), (actual));                   \
        }                                                                        \
    } while (0)

/*
 * A complete, well-formed pairing response, copied from the shape the Worker
 * actually returns (`apps/worker/src/routes/device-api.ts`, the `c.json({...})`
 * at the end of `handlePairOrRecover`). The keys are snake_case on the wire; a
 * board that reads camelCase finds nothing and strands pairing at Step 4.
 */
static const char *k_full_response =
    "{"
    "\"board_instance_id\":\"board-abc\","
    "\"account_id\":\"acct-123\","
    "\"board_purpose\":\"smart_home\","
    "\"board_paired_at\":\"2026-01-01T00:00:00.000Z\","
    "\"broker_host\":\"mqtt.homecoreos.example\","
    "\"tls_port\":8883,"
    "\"mqtt_username\":\"dev/board-abc\","
    "\"mqtt_password\":\"secret-mqtt-pass\","
    "\"mqtt_client_id\":\"board-abc\","
    "\"topic_prefix\":\"homecoreos/acct-123/board-abc\","
    "\"device_api_token\":\"tok-xyz\","
    "\"emqx_synced\":true,"
    "\"recovered\":false,"
    "\"config\":{\"revision\":7,\"hash\":\"abc\",\"broker_host\":\"nested-must-be-ignored\"}"
    "}";

static void test_parse_full_response(void) {
    hc_pairing_credentials_t creds;
    char missing[48] = {0};
    const hc_pairing_parse_result_t res =
        hc_pairing_parse_response(k_full_response, &creds, missing, sizeof(missing));

    CHECK(res == HC_PAIR_PARSE_OK);
    CHECK_STR_EQ(missing, "");
    CHECK_STR_EQ(creds.board_instance_id, "board-abc");
    CHECK_STR_EQ(creds.account_id, "acct-123");
    CHECK_STR_EQ(creds.broker_host, "mqtt.homecoreos.example");
    CHECK(creds.tls_port == 8883);
    CHECK_STR_EQ(creds.mqtt_username, "dev/board-abc");
    CHECK_STR_EQ(creds.mqtt_password, "secret-mqtt-pass");
    CHECK_STR_EQ(creds.mqtt_client_id, "board-abc");
    CHECK_STR_EQ(creds.topic_prefix, "homecoreos/acct-123/board-abc");
    CHECK_STR_EQ(creds.device_api_token, "tok-xyz");
    CHECK(creds.recovered == false);
    CHECK(hc_pairing_credentials_complete(&creds));
    /* The nested config snapshot must never be read as a credential. */
    CHECK(strcmp(creds.broker_host, "nested-must-be-ignored") != 0);
}

static void test_tls_port_defaults_to_8883(void) {
    const char *json =
        "{"
        "\"board_instance_id\":\"b\",\"account_id\":\"a\","
        "\"broker_host\":\"h\",\"mqtt_username\":\"u\",\"mqtt_password\":\"p\","
        "\"mqtt_client_id\":\"c\",\"topic_prefix\":\"t\",\"device_api_token\":\"k\""
        "}";
    hc_pairing_credentials_t creds;
    CHECK(hc_pairing_parse_response(json, &creds, NULL, 0) == HC_PAIR_PARSE_OK);
    CHECK(creds.tls_port == HC_PAIR_DEFAULT_TLS_PORT);
    CHECK(creds.tls_port != 0);
}

static void test_missing_field_is_named(void) {
    const char *json =
        "{"
        "\"board_instance_id\":\"b\",\"account_id\":\"a\","
        "\"broker_host\":\"h\",\"mqtt_username\":\"u\","
        "\"mqtt_client_id\":\"c\",\"topic_prefix\":\"t\",\"device_api_token\":\"k\""
        "}";
    hc_pairing_credentials_t creds;
    char missing[48] = {0};
    CHECK(hc_pairing_parse_response(json, &creds, missing, sizeof(missing)) ==
          HC_PAIR_PARSE_MISSING_FIELD);
    CHECK_STR_EQ(missing, "mqtt_password");
    CHECK(!hc_pairing_credentials_complete(&creds));
}

static void test_truncated_field_is_a_hard_failure(void) {
    /* topic_prefix is 160 bytes; a 400-character prefix cannot be stored, and a
     * truncated one would subscribe/publish on a topic the Worker does not own. */
    char json[1024];
    char long_prefix[400];
    memset(long_prefix, 'p', sizeof(long_prefix) - 1);
    long_prefix[sizeof(long_prefix) - 1] = '\0';
    snprintf(
        json,
        sizeof(json),
        "{\"board_instance_id\":\"b\",\"account_id\":\"a\",\"broker_host\":\"h\","
        "\"mqtt_username\":\"u\",\"mqtt_password\":\"p\",\"mqtt_client_id\":\"c\","
        "\"topic_prefix\":\"%s\",\"device_api_token\":\"k\"}",
        long_prefix
    );
    hc_pairing_credentials_t creds;
    char missing[48] = {0};
    CHECK(hc_pairing_parse_response(json, &creds, missing, sizeof(missing)) ==
          HC_PAIR_PARSE_TRUNCATED_FIELD);
    CHECK_STR_EQ(missing, "topic_prefix");
    CHECK(!hc_pairing_credentials_complete(&creds));
}

static void test_bad_port_and_bad_json(void) {
    hc_pairing_credentials_t creds;
    CHECK(hc_pairing_parse_response("not json at all", &creds, NULL, 0) ==
          HC_PAIR_PARSE_NOT_JSON);
    CHECK(hc_pairing_parse_response(NULL, &creds, NULL, 0) == HC_PAIR_PARSE_NOT_JSON);

    const char *bad_port =
        "{"
        "\"board_instance_id\":\"b\",\"account_id\":\"a\",\"broker_host\":\"h\","
        "\"tls_port\":0,\"mqtt_username\":\"u\",\"mqtt_password\":\"p\","
        "\"mqtt_client_id\":\"c\",\"topic_prefix\":\"t\",\"device_api_token\":\"k\""
        "}";
    CHECK(hc_pairing_parse_response(bad_port, &creds, NULL, 0) == HC_PAIR_PARSE_BAD_PORT);

    const char *too_big =
        "{"
        "\"board_instance_id\":\"b\",\"account_id\":\"a\",\"broker_host\":\"h\","
        "\"tls_port\":70000,\"mqtt_username\":\"u\",\"mqtt_password\":\"p\","
        "\"mqtt_client_id\":\"c\",\"topic_prefix\":\"t\",\"device_api_token\":\"k\""
        "}";
    CHECK(hc_pairing_parse_response(too_big, &creds, NULL, 0) == HC_PAIR_PARSE_BAD_PORT);
}

static void test_parse_result_names(void) {
    CHECK_STR_EQ(hc_pairing_parse_result_name(HC_PAIR_PARSE_OK), "ok");
    CHECK_STR_EQ(hc_pairing_parse_result_name(HC_PAIR_PARSE_NOT_JSON), "response_not_json");
    CHECK_STR_EQ(hc_pairing_parse_result_name(HC_PAIR_PARSE_MISSING_FIELD), "response_missing_field");
    CHECK_STR_EQ(hc_pairing_parse_result_name(HC_PAIR_PARSE_TRUNCATED_FIELD), "response_truncated_field");
    CHECK_STR_EQ(hc_pairing_parse_result_name(HC_PAIR_PARSE_BAD_PORT), "response_bad_port");
}

/*
 * The failure table. Transient means "keep the code and retry"; fatal means
 * "this code will never work again".
 */
static void test_failure_classification(void) {
    /* Transport-level failures: no HTTP status at all. */
    CHECK(hc_pairing_classify_failure(0, NULL) == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(0, "") == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(429, NULL) == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(500, NULL) == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(502, NULL) == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(503, NULL) == HC_PAIR_FAIL_TRANSIENT);

    /* A broker or Worker that is not ready is an operator problem, not a code
     * problem: the code survived and must be retried. */
    CHECK(hc_pairing_classify_failure(409, "broker_not_configured") == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(502, "broker_provision_failed") == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(500, "claim_failed") == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(400, "invalid_request") == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(403, "physical_confirmation_required") == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(403, "identity_proof_required") == HC_PAIR_FAIL_TRANSIENT);

    /* Definitive answers about the code or the board. */
    CHECK(hc_pairing_classify_failure(400, "code_expired") == HC_PAIR_FAIL_FATAL);
    CHECK(hc_pairing_classify_failure(400, "code_already_used") == HC_PAIR_FAIL_FATAL);
    CHECK(hc_pairing_classify_failure(429, "code_attempts_exhausted") == HC_PAIR_FAIL_FATAL);
    CHECK(hc_pairing_classify_failure(400, "invalid_code") == HC_PAIR_FAIL_FATAL);
    CHECK(hc_pairing_classify_failure(403, "account_unavailable") == HC_PAIR_FAIL_FATAL);
    CHECK(hc_pairing_classify_failure(409, "identity_conflict") == HC_PAIR_FAIL_FATAL);
    CHECK(hc_pairing_classify_failure(400, "incompatible_firmware") == HC_PAIR_FAIL_FATAL);
    CHECK(hc_pairing_classify_failure(404, "board_resolution_failed") == HC_PAIR_FAIL_FATAL);
    CHECK(hc_pairing_classify_failure(404, "target_unavailable") == HC_PAIR_FAIL_FATAL);

    /* An unrecognised 4xx keeps the code. Clearing a *valid* code costs the
     * user a new one; retrying a dead code costs a bounded number of requests,
     * and the per-IP limiter is what stops abuse. */
    CHECK(hc_pairing_classify_failure(401, NULL) == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(403, NULL) == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(404, NULL) == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(422, NULL) == HC_PAIR_FAIL_TRANSIENT);
    CHECK(hc_pairing_classify_failure(400, "something_new") == HC_PAIR_FAIL_TRANSIENT);

    /* A code that spent its own attempt budget arrives as 429 and must still be
     * treated as fatal, not as plain rate limiting. */
    CHECK(hc_pairing_classify_failure(429, "code_attempts_exhausted") == HC_PAIR_FAIL_FATAL);
    CHECK(hc_pairing_classify_failure(429, "rate_limited") == HC_PAIR_FAIL_TRANSIENT);
}

static void test_recovery_proof_reason(void) {
    CHECK(hc_pairing_reason_needs_recovery_proof("physical_confirmation_required"));
    CHECK(hc_pairing_reason_needs_recovery_proof("identity_proof_required"));
    CHECK(!hc_pairing_reason_needs_recovery_proof("code_expired"));
    CHECK(!hc_pairing_reason_needs_recovery_proof(""));
    CHECK(!hc_pairing_reason_needs_recovery_proof(NULL));
}

static void test_confirm_method_normalization(void) {
    /* The token an Access image in the field stores. */
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("boot_button"), "button_press");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("boot_btn"), "button_press");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("boot"), "button_press");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("button"), "button_press");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("recovery_button"), "button_press");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("BOOT_BUTTON"), "button_press");

    /* Values the Worker already accepts are passed through unchanged. */
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("button_press"), "button_press");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("local_portal"), "local_portal");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("ble_recovery"), "ble_recovery");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("recovery_console"), "recovery_console");

    /* Local aliases for the two local transports. */
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("portal"), "local_portal");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("softap"), "local_portal");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("wifi_portal"), "local_portal");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("ble"), "ble_recovery");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("console"), "recovery_console");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("usb"), "recovery_console");

    /* Nothing stored (or something unrecognised): the safest local claim is that
     * a human used the setup page, which the Worker accepts. */
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method(""), "local_portal");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method(NULL), "local_portal");
    CHECK_STR_EQ(hc_pairing_normalize_recovery_method("wat"), "local_portal");
}

static void test_failure_stages_are_stable_and_sanitized(void) {
    CHECK_STR_EQ(hc_pairing_failure_stage(0, NULL), "pairing_request_failed");
    CHECK_STR_EQ(hc_pairing_failure_stage(429, NULL), "pairing_rate_limited");
    CHECK_STR_EQ(hc_pairing_failure_stage(503, NULL), "worker_unavailable");
    CHECK_STR_EQ(hc_pairing_failure_stage(400, "code_expired"), "pairing_code_expired");
    CHECK_STR_EQ(hc_pairing_failure_stage(400, "code_already_used"), "pairing_code_used");
    CHECK_STR_EQ(hc_pairing_failure_stage(400, "invalid_code"), "pairing_code_invalid");
    CHECK_STR_EQ(hc_pairing_failure_stage(403, "physical_confirmation_required"),
                 "recovery_proof_required");
    CHECK_STR_EQ(hc_pairing_failure_stage(409, "broker_not_configured"),
                 "broker_not_configured");
    CHECK_STR_EQ(hc_pairing_failure_stage(400, "incompatible_firmware"),
                 "firmware_mismatch");
    CHECK_STR_EQ(hc_pairing_failure_stage(400, "identity_conflict"), "identity_conflict");

    /* Whatever the Worker says, the stage token is short and never a secret:
     * a stage is bounded and contains no digits of a pairing code. */
    const char *stage = hc_pairing_failure_stage(400, "code_expired");
    CHECK(strlen(stage) < 40);
    CHECK(strstr(stage, "123456") == NULL);
    CHECK(strchr(stage, ':') == NULL);
    CHECK(strchr(stage, '@') == NULL);
}

static void test_backoff_is_bounded(void) {
    const uint32_t first = hc_pairing_backoff_ms(1);
    const uint32_t second = hc_pairing_backoff_ms(2);
    const uint32_t third = hc_pairing_backoff_ms(3);
    CHECK(first >= 5000U);
    CHECK(second > first);
    CHECK(third > second);
    CHECK(hc_pairing_backoff_ms(5) == 60000U);
    /* Never unbounded: a board must keep trying, not give up. */
    CHECK(hc_pairing_backoff_ms(50) <= 120000U);
    CHECK(hc_pairing_backoff_ms(50) > 0U);
    /* Attempt 0 is treated as the first attempt, not as a zero delay. */
    CHECK(hc_pairing_backoff_ms(0) == first);
}

static void test_top_level_json_readers(void) {
    const char *json = "{\"a\":\"x\\\"y\",\"n\":42,\"b\":true,\"nested\":{\"a\":\"no\"}}";
    char buf[16];

    CHECK(hc_json_get_top_level(json, "a", buf, sizeof(buf), NULL));
    CHECK_STR_EQ(buf, "x\"y");

    double num = 0;
    CHECK(hc_json_get_top_level_number(json, "n", &num));
    CHECK(num == 42);

    bool flag = false;
    CHECK(hc_json_get_top_level_bool(json, "b", &flag));
    CHECK(flag == true);

    /* Absent keys report false and leave the buffer empty. */
    CHECK(!hc_json_get_top_level(json, "missing", buf, sizeof(buf), NULL));
    CHECK_STR_EQ(buf, "");
    /* The nested object's key must not be picked up as a top-level key. */
    CHECK(!hc_json_get_top_level(json, "nested", buf, sizeof(buf), NULL));

    /* A value that does not fit reports truncation so the caller can fail hard
     * instead of storing a broken credential. */
    bool truncated = false;
    char small[2];
    CHECK(hc_json_get_top_level(json, "a", small, sizeof(small), &truncated));
    CHECK(truncated);
}

int main(void) {
    test_parse_full_response();
    test_tls_port_defaults_to_8883();
    test_missing_field_is_named();
    test_truncated_field_is_a_hard_failure();
    test_bad_port_and_bad_json();
    test_parse_result_names();
    test_failure_classification();
    test_recovery_proof_reason();
    test_confirm_method_normalization();
    test_failure_stages_are_stable_and_sanitized();
    test_backoff_is_bounded();
    test_top_level_json_readers();

    if (g_failures == 0) {
        printf("test_pairing_logic: %d checks passed\n", g_checks);
        return 0;
    }
    fprintf(stderr, "test_pairing_logic: %d of %d checks FAILED\n", g_failures, g_checks);
    return 1;
}
