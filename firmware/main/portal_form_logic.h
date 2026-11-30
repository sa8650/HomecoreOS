#pragma once

/**
 * Local setup-page form validation and classification — pure logic.
 *
 * The BLE provisioning payload and the local Wi-Fi webpage submit the same
 * configuration (SSID, password, website URL, one-time pairing code) and must
 * follow the same rules. This module is the single place those rules live, so
 * the two transports can never drift apart: both call
 * `hc_portal_evaluate_form()` and apply the decision it returns.
 *
 * Two page profiles share the module:
 *   - the standard HomecoreOS Controller page (mode select: update Wi-Fi,
 *     pair a new controller, recover/re-pair), and
 *   - the Attendly Reader page (no mode select: a paired board repairs Wi-Fi
 *     unless a new pairing code is supplied, an unpaired board must supply
 *     one).
 *
 * The module never touches NVS or the radio; it only validates and
 * classifies. It is deliberately hardware-free so the host test suite can
 * exercise every rule, including long SSID/password values and URL handling.
 */
#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/** 802.11 SSID and WPA2 passphrase limits (bytes, not characters). */
#define HC_PORTAL_SSID_MAX_LEN 63U
#define HC_PORTAL_PASSWORD_MAX_LEN 63U
/** One-time pairing codes are always exactly six digits. */
#define HC_PORTAL_PAIR_CODE_LEN 6U

typedef struct {
    /** True for the Attendly Reader page profile. */
    bool is_access;
    /** True when the board is already paired (repair, not first setup). */
    bool is_paired;
    /** Stored physical proof (BOOT held at boot / recovery session). */
    bool physical_confirmed;
    /**
     * Form mode: "wifi_only" | "pair" | "recover" | "".
     * The Attendly page sends no mode ("" or "wifi_only"); the decision is
     * derived from whether a pairing code was supplied.
     */
    const char *mode;
    /** Wi-Fi network name; "" means "keep the stored value" (paired only). */
    const char *ssid;
    /** Wi-Fi password; "" means "keep the stored value". */
    const char *password;
    /** Raw website URL input; "" means "keep the stored value". */
    const char *backend_url;
    /** Pairing code input; "" means no code was submitted. */
    const char *pair_code;
    /** "1" when the physical-confirmation checkbox was ticked, else "". */
    const char *phys_confirm;
    /** Currently stored website URL ("" when the board has none). */
    const char *stored_backend_url;
} hc_portal_form_input_t;

typedef struct {
    /** True when the submission may be saved and applied. */
    bool ok;
    /** User-facing reason when `ok` is false; "" otherwise. Never a secret. */
    char error[128];
    /** Wi-Fi-only repair: keep pairing, MQTT credentials and identity. */
    bool is_repair;
    /** Submit the pairing code (first pairing or re-pair). */
    bool is_pair;
    /** Recovery re-pair (physical proof was required and supplied). */
    bool is_recover;
    /**
     * Whether the page should show the website-URL field at all: only when
     * the board has no valid stored default.
     */
    bool show_url_field;
} hc_portal_form_decision_t;

/**
 * Validates one setup-page submission and classifies it.
 *
 * `out` is always fully written (zeroed first). A submission that fails
 * validation reports `ok == false` with a plain-language `error` the page
 * can show verbatim; no secret is ever copied into it.
 */
void hc_portal_evaluate_form(const hc_portal_form_input_t *in, hc_portal_form_decision_t *out);

#ifdef __cplusplus
}
#endif
