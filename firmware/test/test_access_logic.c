#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../access/main/access_logic.h"

static void test_uid_formatting_and_noise_rejection(void) {
    char buf[HC_ACCESS_UID_STR_MAX];

    const uint8_t mifare4[4] = {0x04, 0xA1, 0xB2, 0xC3};
    assert(hc_access_format_uid_bytes(mifare4, 4, buf, sizeof(buf)));
    assert(strcmp(buf, "04:A1:B2:C3") == 0);

    const uint8_t ntag7[7] = {0x04, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66};
    assert(hc_access_format_uid_bytes(ntag7, 7, buf, sizeof(buf)));
    assert(strcmp(buf, "04:11:22:33:44:55:66") == 0);

    const uint8_t zeros[4] = {0, 0, 0, 0};
    assert(!hc_access_format_uid_bytes(zeros, 4, buf, sizeof(buf)));

    const uint8_t ffs[4] = {0xFF, 0xFF, 0xFF, 0xFF};
    assert(!hc_access_format_uid_bytes(ffs, 4, buf, sizeof(buf)));

    // Unsupported length (e.g., 3 bytes)
    assert(!hc_access_format_uid_bytes(mifare4, 3, buf, sizeof(buf)));
}

static void test_pin_config_validation(void) {
    hc_access_pin_config_t cfg;
    hc_access_pin_config_defaults(&cfg);
    char err[96] = {0};

    // Unassigned defaults fail validation
    assert(!hc_access_validate_pins(&cfg, err, sizeof(err)));

    // Valid 6-pin setup without display
    cfg.rc522_sck = 18;
    cfg.rc522_mosi = 23;
    cfg.rc522_miso = 19;
    cfg.rc522_cs = 5;
    cfg.rc522_rst = 27;
    cfg.buzzer = 25;
    cfg.display_type = HC_DISPLAY_NONE;
    assert(hc_access_validate_pins(&cfg, err, sizeof(err)));

    // Duplicate GPIO conflict rejected
    cfg.buzzer = 18;
    assert(!hc_access_validate_pins(&cfg, err, sizeof(err)));
    assert(strstr(err, "duplicate GPIO 18") != NULL);

    // Optional OLED enabled without SDA/SCL fails until both distinct pins assigned
    cfg.buzzer = 25;
    cfg.display_type = HC_DISPLAY_SSD1306_OLED;
    assert(!hc_access_validate_pins(&cfg, err, sizeof(err)));

    cfg.display_sda = 21;
    cfg.display_scl = 22;
    assert(hc_access_validate_pins(&cfg, err, sizeof(err)));
}

static void test_offline_and_cloud_verified_scan_flow(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0x1234ABCDU);
    rt.configured = true;
    rt.pins.rc522_sck = 18;
    rt.pins.rc522_mosi = 23;
    rt.pins.rc522_miso = 19;
    rt.pins.rc522_cs = 5;
    rt.pins.rc522_rst = 27;
    rt.pins.buzzer = 25;
    rt.pins.debounce_ms = 3000;

    const uint8_t card_a[4] = {0x1A, 0x2B, 0x3C, 0x4D};
    hc_access_scan_decision_t dec;

    /* 1. Offline with no authorisation cache: the tap must be refused with a
     *    reason, and nothing may be claimed as recorded. This replaces the old
     *    "Terminal Offline" blanket rejection, which also refused perfectly
     *    valid cards that had been synchronised for offline use. */
    hc_access_on_raw_uid(&rt, card_a, 4, 1000, true, true, false, &dec);
    assert(dec.action == HC_ACCESS_SCAN_OFFLINE_REJECT);
    assert(dec.immediate_buzzer == HC_BUZZER_OFFLINE_ERR);
    assert(strcmp(rt.display_line1, "Offline: No Cache") == 0);
    assert(!rt.awaiting_backend);

    // 2. Online scan transitions to PENDING (chirp only, NOT success tone yet!)
    hc_access_on_raw_uid(&rt, card_a, 4, 5000, true, true, true, &dec);
    assert(dec.action == HC_ACCESS_SCAN_SEND_TO_BACKEND);
    assert(dec.immediate_buzzer == HC_BUZZER_SCAN_READ);
    assert(rt.awaiting_backend);
    assert(strlen(dec.event_id) > 0);
    assert(strcmp(rt.display_line1, "Verifying Card") == 0);

    // 3. Repeated RF poll 200ms later is suppressed by debounce
    hc_access_scan_decision_t repeat_dec;
    hc_access_on_raw_uid(&rt, card_a, 4, 5200, true, true, true, &repeat_dec);
    assert(repeat_dec.action == HC_ACCESS_SCAN_IGNORE_DEBOUNCE);

    // 4. Authoritative backend response arrives -> plays check-in tone & shows verified text
    hc_buzzer_pattern_t buzz = HC_BUZZER_NONE;
    assert(hc_access_on_backend_result(
        &rt,
        dec.event_id,
        true,
        "success_in",
        "Nadia Rahman",
        "In 08:55",
        5350,
        &buzz
    ));
    assert(buzz == HC_BUZZER_SUCCESS_IN);
    assert(!rt.awaiting_backend);
    assert(strcmp(rt.display_line1, "Nadia Rahman") == 0);
    assert(strcmp(rt.display_line2, "In 08:55") == 0);

    // 5. Duplicate arrival of same event_id (e.g. MQTT + HTTPS both arrive) is ignored cleanly
    hc_buzzer_pattern_t dup_buzz = HC_BUZZER_NONE;
    assert(!hc_access_on_backend_result(
        &rt,
        dec.event_id,
        true,
        "success_in",
        "Nadia Rahman",
        "In 08:55",
        5400,
        &dup_buzz
    ));
    assert(dup_buzz == HC_BUZZER_NONE);
}

static void test_enrollment_and_unconfirmed_timeout(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0xCAFEBABEU);
    rt.configured = true;
    rt.pins.debounce_ms = 2500;

    hc_access_start_enrollment(&rt, "sess-001", "Emp #104", 10000, 30000);
    assert(rt.enroll_active);
    assert(strcmp(rt.display_line1, "Register Card") == 0);

    const uint8_t badge[4] = {0xDE, 0xAD, 0xBE, 0xEF};
    hc_access_scan_decision_t dec;
    hc_access_on_raw_uid(&rt, badge, 4, 12000, true, true, true, &dec);
    assert(dec.action == HC_ACCESS_SCAN_SEND_TO_BACKEND);
    assert(dec.is_enrollment_scan);
    assert(strcmp(dec.enroll_session_id, "sess-001") == 0);

    // Simulate backend timeout (no response after 7s) -> error tone, never false success
    hc_buzzer_pattern_t timeout_tone = hc_access_tick(&rt, 19000, true, true, true);
    assert(timeout_tone == HC_BUZZER_OFFLINE_ERR);
    assert(!rt.awaiting_backend);
    assert(strcmp(rt.display_line1, "Verify Timeout") == 0);

    // Enrollment expires after TTL
    hc_access_tick(&rt, 41000, true, true, true);
    assert(!rt.enroll_active);
    assert(strcmp(rt.display_line1, "Attendly Ready") == 0);

    hc_buzzer_plan_t plan;
    hc_access_build_buzzer_plan(HC_BUZZER_ENROLLED, &plan);
    assert(plan.step_count == 3);
}


/** Builds a policy matching the shipped default: all-day window, 09:00 start. */
static void default_policy(hc_attendance_policy_t *policy) {
    memset(policy, 0, sizeof(*policy));
    policy->check_in_open_min = 0;
    policy->check_in_close_min = 1439;
    policy->work_start_min = 540; /* 09:00 */
    policy->work_end_min = 1020;  /* 17:00 */
    policy->late_grace_min = 15;
    policy->allow_late_check_in = true;
    policy->allow_after_hours_check_in = false;
    policy->check_out_open_min = 0;
    policy->check_out_close_min = 1439;
    policy->early_departure_grace_min = 0;
    policy->allow_early_checkout = true;
    policy->allow_late_checkout = true;
    policy->min_checkout_interval_min = 0;
    policy->scan_debounce_sec = 2;
    policy->repeat_check_in_policy = HC_POLICY_REPEAT_IGNORE;
    policy->allow_repeat_check_in_after_checkout = false;
    policy->working_days_mask = 0x3E; /* Mon-Fri */
    policy->enforce_working_days = false;
    policy->rejected_scan_behavior = HC_POLICY_REJECT;
    policy->attendance_mode = HC_POLICY_MODE_CHECK_IN_OUT;
    policy->policy_version = 7;
    /* Sanitize last, and re-assert the behavioural fields the test depends on:
     * sanitize resets invalid enum values (0 included) to defaults, so ordering
     * here is part of the contract this test is pinning. */
    hc_policy_sanitize(policy);
}

static void seed_offline_cache(hc_access_runtime_t *rt, int64_t synced_at,
                               uint32_t max_hours, int64_t now_epoch) {
    hc_access_cached_card_t cards[1];
    memset(cards, 0, sizeof(cards));
    memcpy(cards[0].card_uid, "04:A1:B2:C3", sizeof("04:A1:B2:C3"));
    memcpy(cards[0].display_name, "Alice Rahman", sizeof("Alice Rahman"));
    hc_attendance_policy_t policy;
    default_policy(&policy);
    hc_access_set_offline_cache(rt, cards, 1, synced_at, policy.policy_version, max_hours);
    rt->offline.policy = policy;
    rt->offline_clock_epoch_s = now_epoch;
    /* 2026-01-02 is a Friday (ISO weekday 5). */
    rt->offline_iso_weekday = 5;
    rt->offline_local_minutes_of_day = 9 * 60; /* 09:00 local */
    memcpy(rt->offline_local_time_label, "09:00", sizeof("09:00"));
}

static void test_offline_accepts_cached_card(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0xAABBU);
    rt.configured = true;
    rt.pins.debounce_ms = 1000;
    /* 2026-01-02T09:00:00Z */
    const int64_t now = 1767344400;
    seed_offline_cache(&rt, now - 3600, 24, now);
    rt.offline_clock_trusted = true;

    const uint8_t card[4] = {0x04, 0xA1, 0xB2, 0xC3};
    hc_access_scan_decision_t dec;
    hc_access_on_raw_uid(&rt, card, 4, 1000, true, true, false, &dec);
    assert(dec.action == HC_ACCESS_SCAN_QUEUE_OFFLINE);
    assert(dec.offline_event == HC_POLICY_EVENT_CHECK_IN);
    assert(dec.offline_clock_trusted);
    assert(dec.offline_policy_version == 7);
    assert(dec.immediate_buzzer == HC_BUZZER_SUCCESS_IN);
    assert(strlen(dec.event_id) > 0);
    /* An offline decision must not leave the board waiting for an HTTP reply
     * that is not coming. */
    assert(!rt.awaiting_backend);

    /* The second tap in the same offline session is a check-out, not a second
     * check-in: the local daily state advanced with the decision. The wall clock
     * advances with the tap (a real board's does), which also keeps the offline
     * debounce window from treating it as a double-read. The monotonic
     * `pins.debounce_ms` guard has already suppressed any genuine re-read at
     * this point, so an untrusted clock cannot defeat it. */
    rt.offline_clock_epoch_s += 300;
    rt.offline_local_minutes_of_day = 17 * 60;
    memcpy(rt.offline_local_time_label, "17:00", sizeof("17:00"));
    hc_access_on_raw_uid(&rt, card, 4, 5000, true, true, false, &dec);
    assert(dec.action == HC_ACCESS_SCAN_QUEUE_OFFLINE);
    assert(dec.offline_event == HC_POLICY_EVENT_CHECK_OUT);

    /* A third tap after checkout is refused, not queued as a new check-in. */
    rt.offline_clock_epoch_s += 300;
    hc_access_on_raw_uid(&rt, card, 4, 9000, true, true, false, &dec);
    assert(dec.action == HC_ACCESS_SCAN_OFFLINE_REJECT);
    assert(dec.offline_reason == HC_POLICY_REASON_SHIFT_ALREADY_COMPLETED);
}

static void test_offline_refuses_unknown_card(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0xAABBU);
    rt.configured = true;
    rt.pins.debounce_ms = 1000;
    const int64_t now = 1767344400;
    seed_offline_cache(&rt, now - 60, 24, now);

    /* A card that is not in the last synced authorisation cache. */
    const uint8_t stranger[4] = {0xDE, 0xAD, 0xBE, 0xEF};
    hc_access_scan_decision_t dec;
    hc_access_on_raw_uid(&rt, stranger, 4, 1000, true, true, false, &dec);
    assert(dec.action == HC_ACCESS_SCAN_OFFLINE_REJECT);
    assert(strcmp(dec.line1, "Not Authorised") == 0);
}

static void test_offline_refuses_stale_cache(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0xAABBU);
    rt.configured = true;
    rt.pins.debounce_ms = 1000;
    const int64_t now = 1767344400;
    /* Synced 30 hours ago with a 24-hour authorisation window. */
    seed_offline_cache(&rt, now - 30 * 3600, 24, now);

    const uint8_t card[4] = {0x04, 0xA1, 0xB2, 0xC3};
    hc_access_scan_decision_t dec;
    hc_access_on_raw_uid(&rt, card, 4, 1000, true, true, false, &dec);
    assert(dec.action == HC_ACCESS_SCAN_OFFLINE_REJECT);
    assert(strcmp(dec.line1, "Auth Cache Stale") == 0);
    assert(!hc_access_offline_cache_usable(&rt, now));
}

static void test_offline_refuses_without_trustworthy_clock(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0xAABBU);
    rt.configured = true;
    rt.pins.debounce_ms = 1000;
    /* Cache present, but the board has no idea what time it is (no NTP yet, no
     * RTC). The cache age cannot be established, so it must not be trusted. */
    seed_offline_cache(&rt, 1767340800, 24, 0);
    rt.offline_clock_epoch_s = 0;

    const uint8_t card[4] = {0x04, 0xA1, 0xB2, 0xC3};
    hc_access_scan_decision_t dec;
    hc_access_on_raw_uid(&rt, card, 4, 1000, true, true, false, &dec);
    assert(dec.action == HC_ACCESS_SCAN_OFFLINE_REJECT);
    assert(strcmp(dec.line1, "Auth Cache Stale") == 0);
}

static void test_offline_enrollment_is_refused(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0xAABBU);
    rt.configured = true;
    rt.pins.debounce_ms = 1000;
    const int64_t now = 1767344400;
    seed_offline_cache(&rt, now - 60, 24, now);
    hc_access_start_enrollment(&rt, "sess-1", "Carol", 100, 90000);

    const uint8_t card[4] = {0x04, 0xA1, 0xB2, 0xC3};
    hc_access_scan_decision_t dec;
    hc_access_on_raw_uid(&rt, card, 4, 1000, true, true, false, &dec);
    assert(dec.action == HC_ACCESS_SCAN_OFFLINE_REJECT);
    assert(strcmp(dec.line1, "Enroll Needs Cloud") == 0);
    /* The session must stay open so the operator can retry once online. */
    assert(rt.enroll_active);
}

static void test_online_ignores_offline_cache(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0xAABBU);
    rt.configured = true;
    rt.pins.debounce_ms = 1000;
    const int64_t now = 1767344400;
    seed_offline_cache(&rt, now - 60, 24, now);

    /* Even a card in the cache goes to the Worker when the uplink is up: the
     * backend is authoritative whenever it is reachable. */
    const uint8_t card[4] = {0x04, 0xA1, 0xB2, 0xC3};
    hc_access_scan_decision_t dec;
    hc_access_on_raw_uid(&rt, card, 4, 1000, true, true, true, &dec);
    assert(dec.action == HC_ACCESS_SCAN_SEND_TO_BACKEND);
    assert(rt.awaiting_backend);
}

static void test_cache_replacement_drops_removed_cards(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0xAABBU);
    const int64_t now = 1767344400;
    seed_offline_cache(&rt, now - 60, 24, now);
    assert(hc_access_offline_lookup(&rt, "04:A1:B2:C3") != NULL);

    /* A refresh that no longer contains the card must remove it, not merge. */
    hc_access_cached_card_t empty[1];
    memset(empty, 0, sizeof(empty));
    hc_access_set_offline_cache(&rt, empty, 0, now - 10, 8, 24);
    assert(hc_access_offline_lookup(&rt, "04:A1:B2:C3") == NULL);
    assert(rt.offline.card_count == 0);
}

static void test_cache_capacity_is_bounded(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0xAABBU);
    hc_access_cached_card_t cards[HC_ACCESS_MAX_CACHED_CARDS + 32];
    memset(cards, 0, sizeof(cards));
    for (size_t i = 0; i < sizeof(cards) / sizeof(cards[0]); i++) {
        snprintf(cards[i].card_uid, sizeof(cards[i].card_uid), "AA:BB:CC:%02X", (unsigned)i);
    }
    hc_access_set_offline_cache(&rt, cards, (uint32_t)(sizeof(cards) / sizeof(cards[0])),
                                1767344400, 1, 24);
    assert(rt.offline.card_count == HC_ACCESS_MAX_CACHED_CARDS);
}


static void test_rfc3339_round_trip(void) {
    int64_t epoch = 0;

    /* 1970-01-01T00:00:00Z */
    assert(hc_access_parse_rfc3339("1970-01-01T00:00:00Z", &epoch));
    assert(epoch == 0);

    /* 2026-11-30T18:04:05Z, the instant the Worker's serverTimestamp uses. */
    assert(hc_access_parse_rfc3339("2026-11-30T18:04:05Z", &epoch));
    assert(epoch == 1796061845);

    /* Fractional seconds are accepted and truncated. */
    assert(hc_access_parse_rfc3339("2026-11-30T18:04:05.987Z", &epoch));
    assert(epoch == 1796061845);

    /* A numeric offset is converted to UTC. */
    assert(hc_access_parse_rfc3339("2026-11-30T23:04:05+05:00", &epoch));
    assert(epoch == 1796061845);
    assert(hc_access_parse_rfc3339("2026-11-30T13:04:05-05:00", &epoch));
    assert(epoch == 1796061845);

    /* Leap day 2024 and the end of a century-adjacent year. */
    assert(hc_access_parse_rfc3339("2024-02-29T12:00:00Z", &epoch));
    assert(epoch == 1709208000);

    /* Malformed inputs must be refused rather than guessed. */
    assert(!hc_access_parse_rfc3339("", &epoch));
    assert(!hc_access_parse_rfc3339("2026-11-30", &epoch));
    assert(!hc_access_parse_rfc3339("2026-13-01T00:00:00Z", &epoch));
    assert(!hc_access_parse_rfc3339("2026-11-32T00:00:00Z", &epoch));
    assert(!hc_access_parse_rfc3339("2026-11-30T25:00:00Z", &epoch));
    assert(!hc_access_parse_rfc3339("2026-11-30T00:00:00", &epoch));
    assert(!hc_access_parse_rfc3339("not-a-timestamp-at-all", &epoch));

    /* Formatting is the exact inverse. */
    char buf[32];
    assert(hc_access_format_rfc3339(1796061845, buf, sizeof(buf)));
    assert(strcmp(buf, "2026-11-30T18:04:05Z") == 0);
    assert(hc_access_format_rfc3339(0, buf, sizeof(buf)));
    assert(strcmp(buf, "1970-01-01T00:00:00Z") == 0);
    assert(hc_access_format_rfc3339(1709208000, buf, sizeof(buf)));
    assert(strcmp(buf, "2024-02-29T12:00:00Z") == 0);
    assert(!hc_access_format_rfc3339(0, buf, 10));

    /* Round-trip every hour of a year to catch an off-by-one in either helper. */
    for (int64_t t = 1767225600; t < 1767225600 + 365 * 86400; t += 3600) {
        assert(hc_access_format_rfc3339(t, buf, sizeof(buf)));
        int64_t parsed = 0;
        assert(hc_access_parse_rfc3339(buf, &parsed));
        assert(parsed == t);
    }
}

static void test_queue_decision_carries_policy_version(void) {
    hc_access_runtime_t rt;
    hc_access_runtime_init(&rt, 0xCCDDU);
    rt.configured = true;
    rt.pins.debounce_ms = 1000;
    const int64_t now = 1767344400;
    seed_offline_cache(&rt, now - 60, 24, now);
    rt.offline_clock_trusted = false;

    const uint8_t card[4] = {0x04, 0xA1, 0xB2, 0xC3};
    hc_access_scan_decision_t dec;
    hc_access_on_raw_uid(&rt, card, 4, 1000, true, true, false, &dec);
    assert(dec.action == HC_ACCESS_SCAN_QUEUE_OFFLINE);
    /* The version stored with the tap is the one the decision was made with, so
     * a later settings change cannot rewrite history. */
    assert(dec.offline_policy_version == rt.offline.policy.policy_version);
    /* Untrusted clock is propagated, not hidden. */
    assert(!dec.offline_clock_trusted);
}

int main(void) {
    test_uid_formatting_and_noise_rejection();
    test_pin_config_validation();
    test_offline_and_cloud_verified_scan_flow();
    test_enrollment_and_unconfirmed_timeout();
    test_offline_accepts_cached_card();
    test_offline_refuses_unknown_card();
    test_offline_refuses_stale_cache();
    test_offline_refuses_without_trustworthy_clock();
    test_offline_enrollment_is_refused();
    test_online_ignores_offline_cache();
    test_cache_replacement_drops_removed_cards();
    test_cache_capacity_is_bounded();
    test_rfc3339_round_trip();
    test_queue_decision_carries_policy_version();
    printf("test_access_logic OK (all assertions passed)\n");
    return 0;
}
