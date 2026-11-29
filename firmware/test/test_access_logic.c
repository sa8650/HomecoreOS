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

    // 1. Offline scan MUST be rejected locally and NEVER pretend attendance succeeded
    hc_access_on_raw_uid(&rt, card_a, 4, 1000, true, true, false, &dec);
    assert(dec.action == HC_ACCESS_SCAN_OFFLINE_REJECT);
    assert(dec.immediate_buzzer == HC_BUZZER_OFFLINE_ERR);
    assert(strcmp(rt.display_line1, "Terminal Offline") == 0);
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

int main(void) {
    test_uid_formatting_and_noise_rejection();
    test_pin_config_validation();
    test_offline_and_cloud_verified_scan_flow();
    test_enrollment_and_unconfirmed_timeout();
    printf("test_access_logic OK (all assertions passed)\n");
    return 0;
}
