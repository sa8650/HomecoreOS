#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "../access/main/attendance_policy.h"
#include "../access/main/generated/attendance_policy_vectors.h"

/**
 * Cross-runtime policy conformance.
 *
 * Every vector in `packages/shared/test/attendance-policy-vectors.json` is
 * executed here through the firmware's C mirror. If the board and the Worker
 * ever disagree, this test fails before either ships — which is the whole
 * point of keeping one decision table with two implementations.
 */
static int failures = 0;

static void check_vector(const hc_policy_vector_t *v) {
    hc_policy_decision_t dec;
    hc_attendance_policy_t policy = v->policy;
    hc_policy_sanitize(&policy);

    hc_policy_evaluate(&policy, &v->input, v->employee_name, &dec);

    if (dec.accepted != v->expect_accepted) {
        printf(
            "FAIL %s: accepted=%d expected=%d\n",
            v->name,
            (int)dec.accepted,
            (int)v->expect_accepted
        );
        failures++;
        return;
    }
    if (dec.event != v->expect_event) {
        printf(
            "FAIL %s: event=%s expected=%s\n",
            v->name,
            hc_policy_event_token(dec.event),
            hc_policy_event_token(v->expect_event)
        );
        failures++;
        return;
    }
    if (dec.reason != v->expect_reason) {
        printf(
            "FAIL %s: reason=%s expected=%s\n",
            v->name,
            hc_policy_reason_token(dec.reason),
            hc_policy_reason_token(v->expect_reason)
        );
        failures++;
        return;
    }
    if (dec.late_minutes != v->expect_late_minutes) {
        printf(
            "FAIL %s: late=%u expected=%u\n",
            v->name,
            (unsigned)dec.late_minutes,
            (unsigned)v->expect_late_minutes
        );
        failures++;
        return;
    }
    if (dec.early_departure != v->expect_early_departure) {
        printf("FAIL %s: early_departure mismatch\n", v->name);
        failures++;
        return;
    }
    if (strcmp(dec.display_line1, v->expect_line1) != 0) {
        printf(
            "FAIL %s: line1=\"%s\" expected \"%s\"\n",
            v->name,
            dec.display_line1,
            v->expect_line1
        );
        failures++;
        return;
    }
    if (strcmp(dec.display_line2, v->expect_line2) != 0) {
        printf(
            "FAIL %s: line2=\"%s\" expected \"%s\"\n",
            v->name,
            dec.display_line2,
            v->expect_line2
        );
        failures++;
        return;
    }
}

static void test_parse_hhmm(void) {
    uint16_t out = 0;
    assert(hc_policy_parse_hhmm("09:00", &out) && out == 540);
    assert(hc_policy_parse_hhmm("23:59", &out) && out == 1439);
    assert(!hc_policy_parse_hhmm("24:00", &out));
    assert(!hc_policy_parse_hhmm("09:60", &out));
    assert(!hc_policy_parse_hhmm("9:00", &out));
    assert(!hc_policy_parse_hhmm("09:00x", &out));
    assert(!hc_policy_parse_hhmm(NULL, &out));
}

static void test_sanitize_clamps(void) {
    hc_attendance_policy_t p;
    memset(&p, 0, sizeof(p));
    p.late_grace_min = 900;
    p.min_checkout_interval_min = 9999;
    p.scan_debounce_sec = 1;
    p.working_days_mask = 0;
    hc_policy_sanitize(&p);
    assert(p.late_grace_min == 240);
    assert(p.min_checkout_interval_min == 480);
    assert(p.scan_debounce_sec == 2);
    assert(p.working_days_mask == 0x3E);
    assert(p.attendance_mode == HC_POLICY_MODE_CHECK_IN_OUT);
    assert(p.repeat_check_in_policy == HC_POLICY_REPEAT_IGNORE);
    assert(p.rejected_scan_behavior == HC_POLICY_REJECT);
}

static void test_display_truncation_is_ascii_safe(void) {
    char out[HC_POLICY_DISPLAY_MAX];
    hc_policy_truncate_display("  Nadia\x01 Rahman  ", out, sizeof(out), 16);
    assert(strcmp(out, "Nadia Rahman") == 0);

    hc_policy_truncate_display("A very long employee name", out, sizeof(out), 16);
    assert(strlen(out) == 16);
    assert(strcmp(out, "A very long empl") == 0);
}

int main(void) {
    for (size_t i = 0; i < HC_POLICY_VECTOR_COUNT; i++) {
        check_vector(&k_hc_policy_vectors[i]);
    }
    test_parse_hhmm();
    test_sanitize_clamps();
    test_display_truncation_is_ascii_safe();

    if (failures > 0) {
        printf("test_attendance_policy FAILED (%d vectors)\n", failures);
        return 1;
    }
    printf(
        "test_attendance_policy OK (%u shared vectors, C mirror matches TypeScript)\n",
        (unsigned)HC_POLICY_VECTOR_COUNT
    );
    return 0;
}
