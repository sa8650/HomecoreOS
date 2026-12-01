#pragma once

/**
 * Normalisation of the HomecoreOS website URL a user types into a setup page.
 *
 * The portal, the BLE payload and the recovery console all accept the same
 * field, and every one of them used to store whatever was typed. A trailing
 * slash then produced `https://host//api/device/...` on the wire, which some
 * proxies reject and others rewrite — a setup that looks correct in the UI and
 * fails only on the board. This helper makes the stored value canonical:
 *
 *   "https://homecoreos.app/"        -> "https://homecoreos.app"
 *   "http://192.168.1.5:8787///"     -> "http://192.168.1.5:8787"
 *   "homecoreos.app"                 -> "https://homecoreos.app"
 *   "   https://example.com/base/ "  -> "https://example.com/base"
 *
 * Only the URL's structural slashes are touched: a scheme is added when one is
 * missing, the host is lowercased, and trailing slashes are removed. A path
 * prefix, port and query string survive unchanged.
 */
#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Writes the normalised URL into `out`.
 *
 * Returns true when `raw` holds a usable URL and something was written. Returns
 * false (and writes "") for empty input, a scheme that is not http/https, or a
 * host that is empty — callers must then keep the previously stored value
 * instead of saving a URL the board could never reach.
 */
bool hc_normalize_backend_url(const char *raw, char *out, size_t out_cap);

/**
 * True when attendance may be submitted to this backend URL.
 *
 * HTTPS is required; plain HTTP is accepted only for loopback
 * (localhost / 127.0.0.0/8 / [::1]), where the traffic never leaves the
 * machine. A false answer means the board keeps every tap in the offline
 * queue instead of sending it in the clear.
 */
bool hc_backend_url_is_secure(const char *url);

#ifdef __cplusplus
}
#endif
