#include "portal_form_logic.h"

#include <string.h>

#include "url_normalize.h"

static bool is_all_digits(const char *s, size_t len) {
    for (size_t i = 0; i < len; i++) {
        if (s[i] < '0' || s[i] > '9') return false;
    }
    return true;
}

static void set_error(hc_portal_form_decision_t *out, const char *msg) {
    out->ok = false;
    if (msg) {
        size_t len = strlen(msg);
        if (len >= sizeof(out->error)) len = sizeof(out->error) - 1;
        memcpy(out->error, msg, len);
        out->error[len] = '\0';
    }
}

void hc_portal_evaluate_form(const hc_portal_form_input_t *in, hc_portal_form_decision_t *out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    if (!in) {
        set_error(out, "The setup form was empty.");
        return;
    }

    const char *mode = in->mode ? in->mode : "";
    const char *ssid = in->ssid ? in->ssid : "";
    const char *password = in->password ? in->password : "";
    const char *backend_url = in->backend_url ? in->backend_url : "";
    const char *pair_code = in->pair_code ? in->pair_code : "";
    const char *phys_confirm = in->phys_confirm ? in->phys_confirm : "";
    const char *stored_url = in->stored_backend_url ? in->stored_backend_url : "";

    /* The URL field is only shown when the board has no valid stored
     * default; a board that already knows its website must not be asked
     * for it again. */
    {
        char probe[192];
        out->show_url_field = !hc_normalize_backend_url(stored_url, probe, sizeof(probe));
    }

    const bool mode_is_recover = (strcmp(mode, "recover") == 0);
    const bool mode_is_pair = (strcmp(mode, "pair") == 0);
    const bool mode_is_wifi_only = (strcmp(mode, "wifi_only") == 0);
    const bool has_code = (pair_code[0] != '\0');

    /* --- Wi-Fi network name ------------------------------------------- */
    const size_t ssid_len = strlen(ssid);
    if (ssid_len > HC_PORTAL_SSID_MAX_LEN) {
        set_error(out, "The Wi-Fi network name is too long (maximum 63 characters).");
        return;
    }
    if (ssid_len == 0 && !in->is_paired) {
        set_error(out, "Enter the Wi-Fi network name (SSID).");
        return;
    }

    /* --- Wi-Fi password ------------------------------------------------- */
    if (strlen(password) > HC_PORTAL_PASSWORD_MAX_LEN) {
        set_error(out, "The Wi-Fi password is too long (maximum 63 characters).");
        return;
    }

    /* --- Website URL ----------------------------------------------------- */
    if (backend_url[0] != '\0') {
        char probe[192];
        if (!hc_normalize_backend_url(backend_url, probe, sizeof(probe))) {
            set_error(out, "The website URL is not valid. Use the HomecoreOS website address, for example https://your-worker.workers.dev");
            return;
        }
    }

    /* --- Pairing code ---------------------------------------------------- */
    if (has_code) {
        if (strlen(pair_code) != HC_PORTAL_PAIR_CODE_LEN || !is_all_digits(pair_code, HC_PORTAL_PAIR_CODE_LEN)) {
            set_error(out, "The pairing code must be exactly 6 digits.");
            return;
        }
    }

    /* --- Classification --------------------------------------------------- */
    if (mode_is_recover) {
        /* Recovery re-pairing rotates the board's credentials, so it needs
         * the same physical proof as the recovery console: the user is
         * standing at the board. Stored proof from an earlier session does
         * not count — only a live recovery session or a fresh tick. */
        const bool phys_ok = in->physical_confirmed || (strcmp(phys_confirm, "1") == 0);
        if (!phys_ok) {
            set_error(out, "Physical confirmation is required to re-pair this board. Tick the confirmation box or hold the BOOT/Recovery button for 3 seconds.");
            return;
        }
        if (!has_code) {
            set_error(out, "Enter the recovery pairing code from the HomecoreOS website.");
            return;
        }
        out->is_pair = true;
        out->is_recover = true;
    } else if (in->is_access) {
        /* Attendly Reader page: no mode select. A supplied code always means
         * (re-)pairing; no code on a paired board is a Wi-Fi repair that
         * preserves the Attendly project identity and MQTT credentials; no
         * code on an unpaired board is an incomplete first setup. */
        if (has_code) {
            out->is_pair = true;
        } else if (in->is_paired) {
            out->is_repair = true;
        } else {
            set_error(out, "Enter the Attendly project pairing code from the HomecoreOS website.");
            return;
        }
    } else if (mode_is_pair) {
        if (!has_code) {
            set_error(out, "Enter the 6-digit pairing code from the HomecoreOS website.");
            return;
        }
        out->is_pair = true;
    } else if (mode_is_wifi_only || mode[0] == '\0') {
        /* Standard page, update-Wi-Fi mode (or a form with no mode at all):
         * settings only, pairing is never touched. A code submitted in this
         * mode is ignored, exactly as before. */
        out->is_repair = true;
    } else {
        set_error(out, "Unknown setup action. Reload the page and try again.");
        return;
    }

    out->ok = true;
    out->error[0] = '\0';
}
