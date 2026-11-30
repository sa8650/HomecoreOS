#pragma once

/**
 * Provisioning progress for HomecoreOS-Access.
 *
 * The attendance reader and a controller share the same provisioning
 * supervisor, but a user standing next to a reader with a phone needs a precise
 * answer to "what failed?" — not a generic timeout. This module turns the
 * supervisor's facts into two things every caller can relay unmodified:
 *
 *   - a stable stage token and sentence for the BLE status notification and the
 *     local portal banner;
 *   - the exact condition under which the session may end (BLE + setup AP
 *     closed, "paired" reported).
 *
 * It is deliberately hardware-free so the rules can be tested on a host.
 */
#include <stdbool.h>

#include "provisioning_logic.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    /** Nothing configured yet: discovery is the only sensible message. */
    HC_ACCESS_STAGE_UNPROVISIONED = 0,
    /** Wi-Fi credentials stored; the station is joining the network. */
    HC_ACCESS_STAGE_WIFI_CONNECTING,
    /** Wi-Fi is up; the board holds a code and is claiming it. */
    HC_ACCESS_STAGE_PAIRING,
    /** Credentials accepted; waiting for the broker to authenticate them. */
    HC_ACCESS_STAGE_MQTT_CONNECTING,
    /** Paired and MQTT authenticated; the Worker has not answered yet. */
    HC_ACCESS_STAGE_BACKEND_VERIFYING,
    /** The Worker answered an authenticated heartbeat: the session is done. */
    HC_ACCESS_STAGE_VERIFIED,
    /** The station reported a concrete join failure. */
    HC_ACCESS_STAGE_WIFI_FAILED,
    /** The broker rejected or never accepted the credentials. */
    HC_ACCESS_STAGE_MQTT_FAILED,
    /** A local-page save was stored but the Worker never confirmed it. */
    HC_ACCESS_STAGE_BACKEND_FAILED,
} hc_access_stage_t;

typedef struct {
    bool session_active;
    bool has_wifi_credentials;
    bool has_pair_code;
    bool wifi_connected;
    bool paired;
    bool mqtt_started;
    bool mqtt_connected;
    bool backend_ok;
    bool portal_save_pending;
    bool mqtt_verify_timed_out;
    bool wifi_failed;
} hc_access_progress_input_t;

typedef struct {
    hc_access_stage_t stage;
    /** True only for VERIFIED: the board may report "paired" and close the AP. */
    bool verified;
    /** True when the BLE/portal session must stay reachable. */
    bool keep_interfaces;
    /** Plain sentence for the user; "" when the stage needs no explanation. */
    const char *message;
} hc_access_progress_t;

/**
 * Maps supervisor facts to one stage. Precedence is deliberate: a verified
 * session always wins, a concrete failure is reported before a generic
 * "connecting", and a board that is simply not on Wi-Fi yet is never described
 * as a pairing failure.
 */
hc_access_progress_t hc_access_evaluate_progress(const hc_access_progress_input_t *in);

const char *hc_access_stage_name(hc_access_stage_t stage);

/**
 * The `state` token the BLE client receives. Older clients only know
 * `wifi_connected`, `pairing`, `paired`, `wifi_failed`, `error`; verified
 * sessions reuse `paired`, everything else maps onto the closest of those so a
 * firmware/browser version skew never produces an unknown state.
 */
const char *hc_access_stage_ble_state(hc_access_stage_t stage);

#ifdef __cplusplus
}
#endif
