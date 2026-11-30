#include "../main/portal_form_logic.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

static hc_portal_form_input_t base_input(bool is_access, bool is_paired) {
    hc_portal_form_input_t in;
    memset(&in, 0, sizeof(in));
    in.is_access = is_access;
    in.is_paired = is_paired;
    in.mode = "wifi_only";
    in.ssid = "HomeNetwork";
    in.password = "correct horse";
    in.backend_url = "";
    in.pair_code = "";
    in.phys_confirm = "";
    in.stored_backend_url = "https://homecoreos.example";
    return in;
}

static hc_portal_form_decision_t evaluate(const hc_portal_form_input_t *in) {
    hc_portal_form_decision_t out;
    hc_portal_evaluate_form(in, &out);
    return out;
}

static void test_access_first_setup_requires_code(void) {
    /* Unpaired Attendly reader without a pairing code is an incomplete
     * first setup, not a silent Wi-Fi-only save. */
    hc_portal_form_input_t in = base_input(true, false);
    hc_portal_form_decision_t d = evaluate(&in);
    assert(!d.ok);
    assert(strstr(d.error, "pairing code") != NULL);

    in.pair_code = "123456";
    d = evaluate(&in);
    assert(d.ok);
    assert(d.is_pair);
    assert(!d.is_repair);
    assert(!d.is_recover);
}

static void test_access_repair_preserves_pairing(void) {
    /* Paired reader, no code: a Wi-Fi repair that keeps the Attendly
     * project identity and MQTT credentials. */
    hc_portal_form_input_t in = base_input(true, true);
    in.mode = ""; /* the Attendly page sends no mode select */
    hc_portal_form_decision_t d = evaluate(&in);
    assert(d.ok);
    assert(d.is_repair);
    assert(!d.is_pair);

    /* Paired reader with a new code: an explicit re-pair. */
    in.pair_code = "654321";
    d = evaluate(&in);
    assert(d.ok);
    assert(d.is_pair);
    assert(!d.is_repair);
}

static void test_pair_code_must_be_six_digits(void) {
    hc_portal_form_input_t in = base_input(true, false);
    in.pair_code = "12345";
    hc_portal_form_decision_t d = evaluate(&in);
    assert(!d.ok);
    assert(strstr(d.error, "6 digits") != NULL);

    in.pair_code = "1234567";
    d = evaluate(&in);
    assert(!d.ok);

    in.pair_code = "12a456";
    d = evaluate(&in);
    assert(!d.ok);

    in.pair_code = "000000";
    d = evaluate(&in);
    assert(d.ok);
    assert(d.is_pair);
}

static void test_ssid_and_password_limits(void) {
    hc_portal_form_input_t in = base_input(true, false);
    in.pair_code = "123456";

    /* 63-byte SSID/password are the 802.11/WPA2 maxima and must pass. */
    char ssid63[64];
    memset(ssid63, 'A', 63);
    ssid63[63] = '\0';
    in.ssid = ssid63;
    hc_portal_form_decision_t d = evaluate(&in);
    assert(d.ok);

    /* 64 bytes is over the limit and must be refused, not truncated. */
    char ssid64[65];
    memset(ssid64, 'A', 64);
    ssid64[64] = '\0';
    in.ssid = ssid64;
    d = evaluate(&in);
    assert(!d.ok);
    assert(strstr(d.error, "too long") != NULL);

    in.ssid = "HomeNetwork";
    char pass64[65];
    memset(pass64, 'p', 64);
    pass64[64] = '\0';
    in.password = pass64;
    d = evaluate(&in);
    assert(!d.ok);
    assert(strstr(d.error, "too long") != NULL);

    /* An unpaired board with no SSID at all is incomplete setup. */
    in.password = "correct horse";
    in.ssid = "";
    d = evaluate(&in);
    assert(!d.ok);
    assert(strstr(d.error, "SSID") != NULL);

    /* A paired board may submit an empty SSID (keep the stored one). */
    in.is_paired = true;
    in.pair_code = "";
    d = evaluate(&in);
    assert(d.ok);
    assert(d.is_repair);
}

static void test_url_handling(void) {
    hc_portal_form_input_t in = base_input(true, false);
    in.pair_code = "123456";

    /* A stored valid default hides the URL field. */
    hc_portal_form_decision_t d = evaluate(&in);
    assert(d.ok);
    assert(!d.show_url_field);

    /* No stored default: the field is shown. */
    in.stored_backend_url = "";
    d = evaluate(&in);
    assert(d.ok);
    assert(d.show_url_field);

    /* An unusable stored value also shows the field (the board needs a
     * usable URL before it can reach HomecoreOS). */
    in.stored_backend_url = "ftp://example.com";
    d = evaluate(&in);
    assert(d.ok);
    assert(d.show_url_field);

    /* A typed URL must normalise; a bare host is fine, a bad scheme is not. */
    in.stored_backend_url = "https://homecoreos.example";
    in.backend_url = "homecoreos.example/";
    d = evaluate(&in);
    assert(d.ok);

    in.backend_url = "ftp://example.com";
    d = evaluate(&in);
    assert(!d.ok);
    assert(strstr(d.error, "URL") != NULL);

    in.backend_url = "https://";
    d = evaluate(&in);
    assert(!d.ok);
}

static void test_controller_modes_unchanged(void) {
    /* Standard page: wifi_only is a repair even without a code, and a code
     * submitted in that mode is ignored (never a surprise re-pair). */
    hc_portal_form_input_t in = base_input(false, true);
    in.mode = "wifi_only";
    in.pair_code = "123456";
    hc_portal_form_decision_t d = evaluate(&in);
    assert(d.ok);
    assert(d.is_repair);
    assert(!d.is_pair);

    /* Standard page: pair mode requires a code. */
    in.mode = "pair";
    in.pair_code = "";
    d = evaluate(&in);
    assert(!d.ok);

    in.pair_code = "123456";
    d = evaluate(&in);
    assert(d.ok);
    assert(d.is_pair);
    assert(!d.is_recover);

    /* Unknown modes are refused rather than guessed. */
    in.mode = "factory_reset";
    d = evaluate(&in);
    assert(!d.ok);
}

static void test_recover_requires_physical_proof(void) {
    hc_portal_form_input_t in = base_input(false, true);
    in.mode = "recover";
    in.pair_code = "123456";

    /* No stored proof and no fresh tick: refused. */
    hc_portal_form_decision_t d = evaluate(&in);
    assert(!d.ok);
    assert(strstr(d.error, "Physical confirmation") != NULL);

    /* A fresh checkbox tick authorizes the recovery re-pair. */
    in.phys_confirm = "1";
    d = evaluate(&in);
    assert(d.ok);
    assert(d.is_pair);
    assert(d.is_recover);

    /* A live recovery session (stored proof) also authorizes it. */
    in.phys_confirm = "";
    in.physical_confirmed = true;
    d = evaluate(&in);
    assert(d.ok);
    assert(d.is_recover);

    /* Recovery without a code is incomplete. */
    in.pair_code = "";
    d = evaluate(&in);
    assert(!d.ok);
}

static void test_errors_never_carry_secrets(void) {
    /* The validator's errors are fixed strings; a rejected submission must
     * never echo the password or pairing code back. */
    hc_portal_form_input_t in = base_input(true, false);
    in.password = "super-secret-passphrase";
    in.pair_code = "12x456";
    hc_portal_form_decision_t d = evaluate(&in);
    assert(!d.ok);
    assert(strstr(d.error, "super-secret-passphrase") == NULL);
    assert(strstr(d.error, "12x456") == NULL);
}

int main(void) {
    test_access_first_setup_requires_code();
    test_access_repair_preserves_pairing();
    test_pair_code_must_be_six_digits();
    test_ssid_and_password_limits();
    test_url_handling();
    test_controller_modes_unchanged();
    test_recover_requires_physical_proof();
    test_errors_never_carry_secrets();
    printf("test_portal_form_logic: all assertions passed\n");
    return 0;
}
