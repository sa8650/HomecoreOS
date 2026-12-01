#include "url_normalize.h"

#include <ctype.h>
#include <string.h>

/** Copies one character to `out` unless it would overflow; always terminates. */
static void put(char *out, size_t cap, size_t *len, char c) {
    if (*len + 1 < cap) {
        out[*len] = c;
        (*len)++;
        out[*len] = '\0';
    }
}

static bool is_https(const char *p) {
    return strncmp(p, "https://", 8) == 0;
}

static bool is_http(const char *p) {
    return strncmp(p, "http://", 7) == 0;
}

static bool is_scheme_like(const char *p) {
    /* "something://" or "scheme:rest" — anything before ':' that is a legal
     * scheme character. Used to reject ftp:, ws:, javascript: and friends. */
    const char *colon = strchr(p, ':');
    if (!colon) return false;
    if (colon == p) return false;
    for (const char *q = p; q < colon; q++) {
        const unsigned char c = (unsigned char)*q;
        const bool ok = isalnum(c) || c == '+' || c == '-' || c == '.';
        if (!ok) return false;
    }
    return true;
}

bool hc_backend_url_is_secure(const char *url) {
    if (!url) return false;
    if (is_https(url)) return true;
    if (!is_http(url)) return false;

    /* Plain HTTP is tolerated only for loopback, where the traffic never
     * leaves the machine (local development against `wrangler dev`).
     * Attendance submission everywhere else requires TLS. */
    const char *host = url + 7; /* past "http://" */
    if (*host == '[') {
        /* IPv6 literal: only [::1] is loopback. */
        const char *close = strchr(host, ']');
        if (!close) return false;
        return (close - host) == 4 && strncmp(host, "[::1]", 5) == 0;
    }
    size_t len = 0;
    while (host[len] && host[len] != '/' && host[len] != ':' && host[len] != '?' &&
           host[len] != '#') {
        len++;
    }
    if (len == 0) return false;
    if (len == 9 && strncmp(host, "localhost", 9) == 0) return true;
    /* 127.0.0.0/8 */
    if (len > 4 && strncmp(host, "127.", 4) == 0) return true;
    return false;
}

bool hc_normalize_backend_url(const char *raw, char *out, size_t out_cap) {
    if (!out || out_cap == 0) return false;
    out[0] = '\0';
    if (!raw) return false;

    /* Trim surrounding whitespace. */
    const char *start = raw;
    while (*start && isspace((unsigned char)*start)) start++;
    const char *end = start + strlen(start);
    while (end > start && isspace((unsigned char)end[-1])) end--;
    if (end == start) return false;

    bool add_https = false;
    const char *host_start = start;

    if (is_https(start)) {
        host_start = start + 8;
    } else if (is_http(start)) {
        host_start = start + 7;
    } else if (is_scheme_like(start)) {
        /* Explicit but unsupported scheme: refuse rather than silently
         * rewriting an ftp:// or ws:// URL into something that cannot work. */
        return false;
    } else {
        /* No scheme at all (e.g. "homecoreos.app"): assume HTTPS. */
        add_https = true;
        host_start = start;
        if (strncmp(start, "//", 2) == 0) {
            host_start = start + 2;
        }
    }

    /* The host must be non-empty and must not begin with a separator. */
    if (*host_start == '\0') return false;
    if (*host_start == '/' || *host_start == '?' || *host_start == '#') return false;

    /* Everything after the host (port, path, query) is preserved, but trailing
     * slashes — possibly several — are removed so a later "/api/..." join can
     * never produce "//". */
    const char *trim_to = end;
    while (trim_to > host_start && trim_to[-1] == '/') trim_to--;

    /* An authority ending in "?" or "#" with nothing after it is kept as-is;
     * trimming only removes slashes, so no structural information is lost. */

    size_t len = 0;
    if (add_https) {
        const char *prefix = "https://";
        for (const char *p = prefix; *p; p++) put(out, out_cap, &len, *p);
    } else {
        for (const char *p = start; p < host_start; p++) put(out, out_cap, &len, *p);
    }

    /* Lowercase the host (up to ':', '/', '?' or '#') and copy the remainder
     * verbatim. The scheme separator and any path keep their original case. */
    bool in_host = true;
    for (const char *p = host_start; p < trim_to; p++) {
        char c = *p;
        if (in_host && (c == ':' || c == '/' || c == '?' || c == '#')) in_host = false;
        if (in_host) {
            put(out, out_cap, &len, (char)tolower((unsigned char)c));
        } else {
            put(out, out_cap, &len, c);
        }
    }

    /* Nothing but the scheme was written: no host, so this is unusable. */
    if (len == 0) return false;
    const char *written_host = out + (add_https ? 8 : (size_t)(host_start - start));
    if (*written_host == '\0') {
        out[0] = '\0';
        return false;
    }
    return true;
}
