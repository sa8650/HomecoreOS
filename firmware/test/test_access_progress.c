#include "../main/url_normalize.h"
#include "../access/main/access_progress.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

static void expect_url(const char *raw, const char *want) {
    char out[192];
    const bool ok = hc_normalize_backend_url(raw, out, sizeof(out));
    if (want == NULL) {
        assert(!ok);
        assert(out[0] == '\0');
        return;
    }
    assert(ok);
    if (strcmp(out, want) != 0) {
        printf("normalize('%s') = '%s', want '%s'\n", raw, out, want);
        assert(0);
    }
}

static void test_url_normalization(void) {
    expect_url("https://homecoreos.app/", "https://homecoreos.app");
    expect_url("https://homecoreos.app///", "https://homecoreos.app");
    expect_url("http://192.168.1.5:8787//", "http://192.168.1.5:8787");
    expect_url("homecoreos.app", "https://homecoreos.app");
    expect_url("  https://Example.COM/Base/  ", "https://example.com/Base");
    expect_url("https://HomecoreOS.app", "https://homecoreos.app");
    expect_url("http://host/base?x=1", "http://host/base?x=1");
    /* Blank input and unusable schemes are refused, so the caller keeps the
     * previously stored value rather than saving an unreachable URL. */
    expect_url("", NULL);
    expect_url("   ", NULL);
    expect_url("ftp://example.com", NULL);
    expect_url("https://", NULL);
    expect_url("///", NULL);
}

static void test_https_only_attendance(void) {
    /* HTTPS everywhere: fine. */
    assert(hc_backend_url_is_secure("https://homecoreos.app"));
    assert(hc_backend_url_is_secure("https://192.168.1.5:8787"));
    /* Loopback over plain HTTP stays usable for local development: the
     * traffic never leaves the machine. */
    assert(hc_backend_url_is_secure("http://localhost:8787"));
    assert(hc_backend_url_is_secure("http://127.0.0.1:8787"));
    assert(hc_backend_url_is_secure("http://127.1.2.3"));
    assert(hc_backend_url_is_secure("http://[::1]:8787"));
    /* Any other plaintext backend must not receive attendance. */
    assert(!hc_backend_url_is_secure("http://192.168.1.5:8787"));
    assert(!hc_backend_url_is_secure("http://example.com"));
    assert(!hc_backend_url_is_secure("http://128.0.0.1"));
    assert(!hc_backend_url_is_secure("http://localhost.evil.com"));
    assert(!hc_backend_url_is_secure("http://"));
    assert(!hc_backend_url_is_secure(""));
    assert(!hc_backend_url_is_secure(NULL));
    /* Other schemes are never acceptable for submission. */
    assert(!hc_backend_url_is_secure("ftp://example.com"));
    assert(!hc_backend_url_is_secure("homecoreos.app"));
}

static hc_access_progress_input_t base_input(void) {
    hc_access_progress_input_t in;
    memset(&in, 0, sizeof(in));
    in.session_active = true;
    in.has_wifi_credentials = true;
    return in;
}

static void test_progress_stages(void) {
    /* Verified requires all three facts at once. */
    hc_access_progress_input_t in = base_input();
    in.wifi_connected = true;
    in.paired = true;
    in.mqtt_started = true;
    in.mqtt_connected = true;
    hc_access_progress_t p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_BACKEND_VERIFYING);
    assert(!p.verified);
    assert(p.keep_interfaces);
    in.backend_ok = true;
    p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_VERIFIED);
    assert(p.verified);
    assert(!p.keep_interfaces);
    assert(strcmp(hc_access_stage_ble_state(p.stage), "paired") == 0);

    /* MQTT connect is not success, and is not failure until the window closes. */
    in = base_input();
    in.wifi_connected = true;
    in.paired = true;
    in.mqtt_started = true;
    p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_MQTT_CONNECTING);
    assert(!p.verified);
    assert(p.keep_interfaces);
    in.mqtt_verify_timed_out = true;
    p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_MQTT_FAILED);
    assert(!p.verified);
    assert(strcmp(p.message, "MQTT authentication or broker connection failed") == 0);

    /* A claim that has not happened yet is "pairing", never "paired". */
    in = base_input();
    in.wifi_connected = true;
    in.has_pair_code = true;
    p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_PAIRING);
    assert(strcmp(hc_access_stage_ble_state(p.stage), "pairing") == 0);

    /* Paired but the transport was never started: still not done. */
    in = base_input();
    in.wifi_connected = true;
    in.paired = true;
    p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_MQTT_CONNECTING);
    assert(!p.verified);

    /* Wi-Fi failures surface their own stage instead of a pairing error. */
    in = base_input();
    in.wifi_failed = true;
    p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_WIFI_FAILED);
    assert(!p.verified);

    in = base_input();
    p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_WIFI_CONNECTING);

    /* No credentials yet: unprovisioned, and the AP stays up. */
    in = base_input();
    in.has_wifi_credentials = false;
    p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_UNPROVISIONED);
    assert(p.keep_interfaces);

    /* Wi-Fi up but no code: unprovisioned with an actionable message. */
    in = base_input();
    in.wifi_connected = true;
    p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_UNPROVISIONED);
    assert(strstr(p.message, "pairing code") != NULL);

    /* A portal save that never reaches the Worker reports the backend stage. */
    in = base_input();
    in.wifi_connected = true;
    in.paired = true;
    in.mqtt_started = true;
    in.mqtt_connected = true;
    in.portal_save_pending = true;
    in.mqtt_verify_timed_out = true;
    p = hc_access_evaluate_progress(&in);
    assert(p.stage == HC_ACCESS_STAGE_BACKEND_FAILED);
    assert(p.keep_interfaces);
    assert(strcmp(hc_access_stage_ble_state(p.stage), "error") == 0);
}

int main(void) {
    test_url_normalization();
    test_https_only_attendance();
    test_progress_stages();
    printf("access_progress and url_normalize tests passed\n");
    return 0;
}
