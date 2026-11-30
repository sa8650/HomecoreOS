#include "access_progress.h"

const char *hc_access_stage_name(hc_access_stage_t stage) {
    switch (stage) {
        case HC_ACCESS_STAGE_UNPROVISIONED: return "unprovisioned";
        case HC_ACCESS_STAGE_WIFI_CONNECTING: return "wifi_connecting";
        case HC_ACCESS_STAGE_PAIRING: return "pairing";
        case HC_ACCESS_STAGE_MQTT_CONNECTING: return "mqtt_connecting";
        case HC_ACCESS_STAGE_BACKEND_VERIFYING: return "backend_verifying";
        case HC_ACCESS_STAGE_VERIFIED: return "verified";
        case HC_ACCESS_STAGE_WIFI_FAILED: return "wifi_failed";
        case HC_ACCESS_STAGE_MQTT_FAILED: return "mqtt_failed";
        case HC_ACCESS_STAGE_BACKEND_FAILED: return "backend_failed";
    }
    return "unprovisioned";
}

const char *hc_access_stage_ble_state(hc_access_stage_t stage) {
    switch (stage) {
        case HC_ACCESS_STAGE_UNPROVISIONED: return "unprovisioned";
        case HC_ACCESS_STAGE_WIFI_CONNECTING: return "connecting_wifi";
        case HC_ACCESS_STAGE_PAIRING: return "pairing";
        case HC_ACCESS_STAGE_MQTT_CONNECTING: return "pairing";
        case HC_ACCESS_STAGE_BACKEND_VERIFYING: return "wifi_connected";
        case HC_ACCESS_STAGE_VERIFIED: return "paired";
        case HC_ACCESS_STAGE_WIFI_FAILED: return "wifi_failed";
        case HC_ACCESS_STAGE_MQTT_FAILED: return "error";
        case HC_ACCESS_STAGE_BACKEND_FAILED: return "error";
    }
    return "unprovisioned";
}

hc_access_progress_t hc_access_evaluate_progress(const hc_access_progress_input_t *in) {
    hc_access_progress_t out;
    out.stage = HC_ACCESS_STAGE_UNPROVISIONED;
    out.verified = false;
    out.keep_interfaces = true;
    out.message = "";

    if (!in) return out;

    /* Verified is the only state that permits teardown, and it requires every
     * fact at once: paired, MQTT authenticated, and a Worker heartbeat. */
    if (in->paired && in->mqtt_connected && in->backend_ok) {
        out.stage = HC_ACCESS_STAGE_VERIFIED;
        out.verified = true;
        out.keep_interfaces = false;
        out.message = "Connected and verified by HomecoreOS";
        return out;
    }

    if (in->wifi_failed) {
        out.stage = HC_ACCESS_STAGE_WIFI_FAILED;
        out.message = "The board could not join the Wi-Fi network";
        return out;
    }

    if (!in->wifi_connected) {
        if (!in->has_wifi_credentials) {
            out.stage = HC_ACCESS_STAGE_UNPROVISIONED;
            out.message = "Waiting for Wi-Fi details";
        } else {
            out.stage = HC_ACCESS_STAGE_WIFI_CONNECTING;
            out.message = "Joining the Wi-Fi network";
        }
        return out;
    }

    if (!in->paired && !in->has_pair_code) {
        /* Wi-Fi is up but this board has nothing to pair with yet. Still
         * "unprovisioned", not a failure: the user has to enter a code. */
        out.stage = HC_ACCESS_STAGE_UNPROVISIONED;
        out.message = "Enter the pairing code on the board's local page";
        return out;
    }

    if (!in->paired) {
        out.stage = HC_ACCESS_STAGE_PAIRING;
        out.message = "Claiming the pairing code";
        return out;
    }

    if (!in->mqtt_started) {
        out.stage = HC_ACCESS_STAGE_MQTT_CONNECTING;
        out.message = "Starting the HomecoreOS connection";
        return out;
    }

    if (!in->mqtt_connected) {
        if (in->mqtt_verify_timed_out) {
            out.stage = HC_ACCESS_STAGE_MQTT_FAILED;
            out.message = "MQTT authentication or broker connection failed";
        } else {
            out.stage = HC_ACCESS_STAGE_MQTT_CONNECTING;
            out.message = "Authenticating with the HomecoreOS broker";
        }
        return out;
    }

    if (!in->backend_ok) {
        if (in->portal_save_pending && in->mqtt_verify_timed_out) {
            out.stage = HC_ACCESS_STAGE_BACKEND_FAILED;
            out.message = "Settings saved, but HomecoreOS never confirmed the board";
        } else {
            out.stage = HC_ACCESS_STAGE_BACKEND_VERIFYING;
            out.message = "Confirming the board with HomecoreOS";
        }
        return out;
    }

    /* Paired, MQTT up, Worker answered, but `paired` above already handled it;
     * this is only reached if a caller clears `paired` mid-session. */
    out.stage = HC_ACCESS_STAGE_BACKEND_VERIFYING;
    out.message = "Confirming the board with HomecoreOS";
    return out;
}
