#include "homecore_config.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_event.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"

static const char *TAG = "hc_wifi";

#if !HOMECORE_HAS_WIFI

void hc_wifi_get_mac_uid(char *out_buf, size_t out_len) {
    /* 8 bytes, not 6: ESP_MAC_IEEE802154 can report an 8-byte EUI-64 form on
     * some targets, and the buffer must hold whatever esp_read_mac() writes. */
    uint8_t mac[8] = {0};
    if (esp_read_mac(mac, ESP_MAC_BT) != ESP_OK) {
        esp_read_mac(mac, ESP_MAC_IEEE802154);
    }
    hc_format_mac(mac, out_buf, out_len);
}

bool hc_wifi_is_connected(void) {
    return false;
}
bool hc_wifi_take_portal_saved(void) { return false; }

const char *hc_wifi_get_last_error(void) {
    return "No integrated Wi-Fi radio on this board target";
}

esp_err_t hc_wifi_start_portal_ap(homecore_config_t *cfg) {
    (void)cfg;
    ESP_LOGW(TAG, "SoftAP Wi-Fi portal unavailable on %s (no Wi-Fi radio)", HOMECORE_BOARD_SLUG);
    return ESP_ERR_NOT_SUPPORTED;
}

void hc_wifi_stop_portal_ap(void) {}
bool hc_wifi_is_portal_ap_active(void) { return false; }

esp_err_t hc_wifi_apply_new_credentials(homecore_config_t *cfg, const char *ssid, const char *pass) {
    (void)cfg;
    (void)ssid;
    (void)pass;
    return ESP_ERR_NOT_SUPPORTED;
}

esp_err_t hc_wifi_start(homecore_config_t *cfg, bool allow_ap_portal) {
    (void)cfg;
    (void)allow_ap_portal;
    ESP_LOGW(TAG, "Board %s has no integrated Wi-Fi radio; Wi-Fi STA/AP skipped", HOMECORE_BOARD_SLUG);
    return ESP_ERR_NOT_SUPPORTED;
}

#else

#include "esp_wifi.h"
#include "portal_form_logic.h"
#include "recovery_console.h"
#include "recovery_logic.h"
#include "url_normalize.h"

#define WIFI_CONNECTED_BIT BIT0

static EventGroupHandle_t s_wifi_event_group = NULL;
static bool s_stack_inited = false;
static bool s_connected = false;
static bool s_ap_active = false;
static volatile bool s_portal_saved = false;
bool hc_wifi_take_portal_saved(void) {
    bool saved = s_portal_saved;
    s_portal_saved = false;
    return saved;
}
static bool s_sta_started = false;
static int s_retry_num = 0;
static char s_last_wifi_error[96] = {0};
static homecore_config_t *s_cfg_ref = NULL;
static httpd_handle_t s_httpd = NULL;
static esp_netif_t *s_sta_netif = NULL;
static esp_netif_t *s_ap_netif = NULL;
static esp_timer_handle_t s_retry_timer = NULL;

void hc_wifi_get_mac_uid(char *out_buf, size_t out_len) {
    uint8_t mac[6] = {0};
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    hc_format_mac(mac, out_buf, out_len);
}

bool hc_wifi_is_connected(void) {
    return s_connected;
}

const char *hc_wifi_get_last_error(void) {
    return s_last_wifi_error;
}

/**
 * Escapes text for an HTML attribute or text node. A board SSID or a typed URL
 * is arbitrary user input: putting it into the page unescaped lets it break the
 * form (and would be an injection in a page served by the board itself).
 */
static void hc_html_escape(const char *src, char *out, size_t cap) {
    if (!out || cap == 0) return;
    size_t o = 0;
    for (const char *p = src ? src : ""; *p && o + 1 < cap; p++) {
        const char *rep = NULL;
        switch (*p) {
            case '&': rep = "&amp;"; break;
            case '<': rep = "&lt;"; break;
            case '>': rep = "&gt;"; break;
            case '"': rep = "&quot;"; break;
            case '\'': rep = "&#39;"; break;
            default: break;
        }
        if (!rep) { out[o++] = *p; continue; }
        const size_t rep_len = strlen(rep);
        if (o + rep_len + 1 > cap) break;
        memcpy(out + o, rep, rep_len);
        o += rep_len;
    }
    out[o] = '\0';
}

static void url_decode(char *dst, const char *src, size_t max_len) {
    size_t i = 0;
    while (*src && i + 1 < max_len) {
        if (*src == '+') {
            dst[i++] = ' ';
            src++;
        } else if (src[0] == '%' && isxdigit((unsigned char)src[1]) && isxdigit((unsigned char)src[2])) {
            char hex[3] = { src[1], src[2], '\0' };
            dst[i++] = (char)strtol(hex, NULL, 16);
            src += 3;
        } else {
            dst[i++] = *src++;
        }
    }
    dst[i] = '\0';
}

static void extract_form_field(const char *body, const char *key, char *out, size_t max_len) {
    out[0] = '\0';
    size_t key_len = strlen(key);
    const char *p = body;
    while (p && *p) {
        const char *eq = strchr(p, '=');
        if (!eq) break;
        const char *amp = strchr(p, '&');
        if ((size_t)(eq - p) == key_len && strncmp(p, key, key_len) == 0) {
            size_t raw_len = amp ? (size_t)(amp - (eq + 1)) : strlen(eq + 1);
            char *tmp = calloc(1, raw_len + 1);
            if (tmp) {
                memcpy(tmp, eq + 1, raw_len);
                url_decode(out, tmp, max_len);
                free(tmp);
            }
            return;
        }
        p = amp ? (amp + 1) : NULL;
    }
}

bool hc_wifi_is_portal_ap_active(void) {
    return s_ap_active;
}

void hc_wifi_stop_portal_ap(void) {
    if (s_httpd) {
        httpd_stop(s_httpd);
        s_httpd = NULL;
    }
    if (!s_ap_active) return;

    s_ap_active = false;
    const bool has_sta_cfg = s_cfg_ref && strlen(s_cfg_ref->wifi_ssid) > 0;
    if (!has_sta_cfg) {
        /* Nothing to fall back to: leave the radio in STA mode (idle) so the
         * next start does not inherit an AP-only mode. */
        esp_wifi_set_mode(WIFI_MODE_STA);
        ESP_LOGI(TAG, "Closed local setup AP (no saved Wi-Fi; radio idle in STA mode)");
        return;
    }

    esp_wifi_set_mode(WIFI_MODE_STA);
    /* The AP has been the interface carrying this board while the station could
     * not join anything. Returning to STA is therefore a *reconnect*, not just a
     * mode switch: without it the station can sit disconnected with no retry
     * pending (the STA_DISCONNECTED event that would have scheduled one already
     * fired while the AP was up). */
    s_connected = false;
    s_retry_num = 0;
    if (s_retry_timer) {
        esp_timer_stop(s_retry_timer);
    }
    if (!s_sta_started) {
        s_sta_started = true;
        esp_wifi_start();
    } else {
        esp_wifi_disconnect();
        esp_wifi_connect();
    }
    ESP_LOGI(TAG, "Closed local setup AP; reconnecting the station to saved Wi-Fi");
}

/**
 * Number of automatic reconnect attempts that get a serial line.
 *
 * A board that lost its router retries forever with a 2s…60s backoff. Printing
 * every attempt costs a line per retry for hours and tells an operator nothing
 * new after the first failures; the maintained `s_last_wifi_error` (reported in
 * the heartbeat and the recovery snapshot) already carries the live state. The
 * first few attempts stay at INFO/DEBUG so a bench setup
 * still shows the retry loop, and the transition back online is always logged.
 */
#define HC_WIFI_RETRY_LOG_LIMIT 3

static void retry_timer_cb(void *arg) {
    (void)arg;
    if (!s_connected && s_sta_started && s_cfg_ref && strlen(s_cfg_ref->wifi_ssid) > 0) {
        if (s_retry_num < HC_WIFI_RETRY_LOG_LIMIT) {
            ESP_LOGI(TAG, "Attempting automatic Wi-Fi reconnect (attempt #%d)", s_retry_num + 1);
        } else {
            ESP_LOGD(TAG, "Wi-Fi reconnect attempt #%d", s_retry_num + 1);
        }
        esp_wifi_connect();
    }
}

static void apply_sta_config_and_connect(const homecore_config_t *cfg) {
    if (!cfg || strlen(cfg->wifi_ssid) == 0) return;

    wifi_config_t sta_cfg = {0};
    hc_copy_str((char *)sta_cfg.sta.ssid, sizeof(sta_cfg.sta.ssid), cfg->wifi_ssid);
    hc_copy_str((char *)sta_cfg.sta.password, sizeof(sta_cfg.sta.password), cfg->wifi_pass);
    sta_cfg.sta.threshold.authmode =
        strlen(cfg->wifi_pass) > 0 ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;

    s_retry_num = 0;
    s_connected = false;
    esp_wifi_set_mode(s_ap_active ? WIFI_MODE_APSTA : WIFI_MODE_STA);
    esp_wifi_set_config(WIFI_IF_STA, &sta_cfg);
    if (!s_sta_started) {
        s_sta_started = true;
        esp_wifi_start();
    } else {
        esp_wifi_disconnect();
        esp_wifi_connect();
    }
}

/**
 * True for the dedicated HomecoreOS-Access (Attendly) firmware family.
 *
 * The same shared portal serves two page profiles: the standard Controller
 * setup page and the Attendly Reader page. The profile is selected by the
 * firmware family the image was built for — never by user input — so an
 * Attendly board can never render Controller wording (or vice versa).
 */
static bool portal_is_access(void) {
    return strcmp(HOMECORE_FIRMWARE_FAMILY, "homecoreos-access") == 0;
}

/**
 * Live-status script shared by the Attendly setup page and its post-save
 * page. It polls the recovery snapshot and maps the board's provisioning
 * stage onto the Attendly connection stages. Setup is only reported as
 * complete when the board is verified (paired + MQTT authenticated +
 * Worker heartbeat); submitting the form is never reported as success.
 * No secret is ever rendered: the snapshot carries only status facts.
 */
#define HC_ACCESS_STATUS_JS \
    "<script>" \
    "function hcStage(t){var s=t.provisioning_stage||'';" \
    "if(s==='verified'||(t.paired&&t.mqtt_connected&&t.backend_ok))return 'Connected \\u2014 Attendly reader is set up and verified by HomecoreOS.';" \
    "if(s==='wifi_failed')return 'Connecting to Wi-Fi failed: '+(t.wifi_last_error||'the board could not join the network')+'. Check the network name and password, then save again.';" \
    "if(s==='wifi_connecting')return 'Connecting to Wi-Fi\\u2026';" \
    "if(s==='pairing')return 'Authorizing Attendly project\\u2026';" \
    "if(s==='mqtt_connecting')return 'Connecting to MQTT\\u2026';" \
    "if(s==='mqtt_failed')return 'Connecting to MQTT failed: '+(t.mqtt_last_error||'MQTT authentication failed')+'. The pairing code was accepted; check the network and retry.';" \
    "if(s==='backend_verifying')return 'Verifying board with HomecoreOS\\u2026';" \
    "if(s==='backend_failed')return 'Verifying board failed: '+(t.pairing_message||'HomecoreOS has not confirmed the board yet')+'.';" \
    "if(t.wifi_connected)return 'Connecting to HomecoreOS\\u2026';" \
    "return 'Waiting for Wi-Fi details\\u2026';}" \
    "function hcShow(t){var m='<strong>'+hcStage(t)+'</strong><br>Wi-Fi: '+(t.wifi_connected?'connected':'down')+(t.ip?' ('+t.ip+')':'')+' \\u00b7 MQTT: '+(t.mqtt_connected?'connected':'down')+' \\u00b7 '+(t.paired?'paired':'not paired');" \
    "if(t.pairing_failing){m+='<br><strong>Authorizing failed at '+t.pairing_stage+'</strong> (HTTP '+t.pairing_http_status+'). '+(t.pairing_message||'');" \
    "m+=t.pairing_code_cleared?' <em>This code was refused permanently; generate a new one in HomecoreOS.</em>':' <em>The code was kept; retrying automatically.</em>';}" \
    "var e=document.getElementById('hcst');if(e)e.innerHTML=m;" \
    "var i=document.getElementById('hcinfo');if(i)i.innerHTML='Firmware v'+(t.fw_version||'?')+' \\u00b7 Board: '+(t.board_slug||'?')+' \\u00b7 Stage: '+(t.provisioning_stage||'unknown');" \
    "var b=document.getElementById('hcrt');if(b)b.disabled=!t.pairing_retry_supported;}" \
    "function hcPoll(){fetch('/api/recovery',{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){if(j&&j.status)hcShow(j.status);}).catch(function(){});}" \
    "function hcRetry(){fetch('/api/recovery',{method:'POST',headers:{'Content-Type':'application/json'},body:'{\\\"command\\\":\\\"HC REPAIR {\\\\\\\"action\\\\\\\":\\\\\\\"retry_pairing\\\\\\\"}\\\"}'}).then(hcPoll).catch(function(){});}" \
    "var rb=document.getElementById('hcrt');if(rb)rb.onclick=hcRetry;hcPoll();setInterval(hcPoll,3000);" \
    "</script>"

static esp_err_t portal_get_handler_access(httpd_req_t *req) {
    char uid[24];
    hc_wifi_get_mac_uid(uid, sizeof(uid));

    const bool is_paired = s_cfg_ref && s_cfg_ref->paired;

    char ssid_esc[192];
    hc_html_escape(s_cfg_ref ? s_cfg_ref->wifi_ssid : "", ssid_esc, sizeof(ssid_esc));

    /* The URL field is only shown when the board has no valid stored
     * default (same rule the form validator enforces). */
    hc_portal_form_input_t probe_in;
    memset(&probe_in, 0, sizeof(probe_in));
    probe_in.is_access = true;
    probe_in.is_paired = is_paired;
    probe_in.stored_backend_url = s_cfg_ref ? s_cfg_ref->backend_url : "";
    hc_portal_form_decision_t probe;
    hc_portal_evaluate_form(&probe_in, &probe);
    const bool show_url = probe.show_url_field;

    const size_t page_cap = 9216;
    char *page = calloc(1, page_cap);
    if (!page) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "OOM");
        return ESP_FAIL;
    }

    /* One form, one action: Save & Connect. An unpaired reader asks for
     * Wi-Fi + the Attendly project pairing code; a paired reader in repair
     * asks for Wi-Fi only (the pairing code field stays optional so a
     * Wi-Fi change never forces a re-pair). */
    const int page_len = snprintf(
        page,
        page_cap,
        "<!doctype html><html><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
        "<title>Attendly Reader Setup</title>"
        "<style>body{font-family:sans-serif;max-width:460px;margin:1.5rem auto;padding:1rem;background:#0a0a0a;color:#fafafa}"
        "input,select,button{width:100%%;padding:.65rem;margin:.3rem 0 .8rem;border-radius:10px;border:1px solid #333;box-sizing:border-box}"
        "input,select{background:#171717;color:#fff}button{background:#2563eb;color:#fff;font-weight:700;cursor:pointer;border:none}"
        ".card{background:#121212;border:1px solid #262626;border-radius:16px;padding:1.25rem}"
        ".meta{font-size:12px;color:#94a3b8;margin-bottom:1rem}</style></head><body>"
        "<div class='card'><h2>Attendly Reader Setup</h2>"
        "<p class='meta'>UID: <code>%s</code> &middot; Firmware v%s<br>"
        "Board: <code>%s</code> (%s)<br>"
        "Pairing: <strong>%s</strong> &middot; Wi-Fi: <strong>%s</strong></p>"
        "<form method='post' action='/provision'>"
        "<label>Wi-Fi network name<input name='ssid' maxlength='63'%s value='%s' placeholder='HomeNetwork'></label>"
        "<label>Wi-Fi password<input name='password' type='password' maxlength='63' placeholder='%s'></label>"
        "<label>%s<input name='pair_code' maxlength='6'%s pattern='[0-9]{6}' placeholder='123456'></label>"
        "%s"
        "<input type='hidden' name='mode' value='wifi_only'>"
        "<button type='submit'>Save &amp; Connect</button>"
        "<p class='meta'>%s</p>"
        "</form>"
        "<hr style='border-color:#262626;margin:1.25rem 0'>"
        "<h3 style='margin:0 0 .5rem'>Connection</h3>"
        "<div id='hcst' class='meta'>Checking&hellip;</div>"
        "<div id='hcinfo' class='meta'></div>"
        "<button type='button' id='hcrt' disabled>Retry pairing now</button>"
        "<p class='meta'>A retry reuses the code already stored on this board. If the code was refused permanently, generate a new one in HomecoreOS first.</p>"
        HC_ACCESS_STATUS_JS
        "</div></body></html>",
        uid,
        hc_get_runtime_fw_version(),
        HOMECORE_BOARD_SLUG,
        CONFIG_IDF_TARGET,
        is_paired ? "Paired (Preserved)" : "Unpaired",
        s_connected ? "Connected" : (strlen(s_last_wifi_error) > 0 ? s_last_wifi_error : "Disconnected"),
        is_paired ? "" : " required",
        ssid_esc,
        (s_cfg_ref && strlen(s_cfg_ref->wifi_pass) > 0) ? "Leave blank to keep the saved password" : "Wi-Fi password",
        is_paired
            ? "New pairing code (only to re-pair this reader; leave blank to keep Attendly pairing)"
            : "Attendly project pairing code (from the HomecoreOS website)",
        is_paired ? "" : " required",
        show_url
            ? "<label>HomecoreOS website URL<input name='backend_url' required placeholder='https://your-worker.workers.dev' value=''></label>"
            : "",
        is_paired
            ? "Saving updates Wi-Fi and reconnects. Your Attendly project, board identity and MQTT credentials are kept."
            : "Saving connects this reader to Wi-Fi, authorizes the Attendly project with the pairing code, then connects to HomecoreOS over MQTT. Setup is only complete when HomecoreOS verifies the board \\u2014 watch the status below."
    );
    if (page_len < 0 || (size_t)page_len >= page_cap) {
        ESP_LOGE(TAG, "Attendly setup page exceeded its %u-byte buffer", (unsigned)page_cap);
        free(page);
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Page too large");
        return ESP_FAIL;
    }

    httpd_resp_set_type(req, "text/html");
    esp_err_t res = httpd_resp_sendstr(req, page);
    free(page);
    return res;
}

static esp_err_t portal_get_handler(httpd_req_t *req) {
    if (portal_is_access()) {
        return portal_get_handler_access(req);
    }
    char uid[24];
    hc_wifi_get_mac_uid(uid, sizeof(uid));

    const bool is_paired = s_cfg_ref && s_cfg_ref->paired;
    const bool phys_btn = s_cfg_ref && s_cfg_ref->physical_confirmed;

    /* Escaped values are user-controlled (an SSID may contain quotes, a URL is
     * typed by hand), so the page is sized from what it actually has to hold and
     * HTML-escaped below — a fixed buffer that silently truncated was hiding
     * both problems. */
    char ssid_esc[192];
    char url_esc[640];
    hc_html_escape(s_cfg_ref ? s_cfg_ref->wifi_ssid : "", ssid_esc, sizeof(ssid_esc));
    hc_html_escape(s_cfg_ref ? s_cfg_ref->backend_url : "", url_esc, sizeof(url_esc));

    /* The page carries an inline status widget (live pairing diagnostics + an
     * explicit retry), so it is sized for the whole thing and the snprintf
     * result is checked: a truncated HTML page is worse than an error. */
    const size_t page_cap = 9216;
    char *page = calloc(1, page_cap);
    if (!page) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "OOM");
        return ESP_FAIL;
    }

    const int page_len = snprintf(
        page,
        page_cap,
        "<!doctype html><html><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
        "<title>HomecoreOS Controller Setup &amp; Recovery</title>"
        "<style>body{font-family:sans-serif;max-width:460px;margin:1.5rem auto;padding:1rem;background:#0a0a0a;color:#fafafa}"
        "input,select,button{width:100%%;padding:.65rem;margin:.3rem 0 .8rem;border-radius:10px;border:1px solid #333;box-sizing:border-box}"
        "input,select{background:#171717;color:#fff}button{background:#2563eb;color:#fff;font-weight:700;cursor:pointer;border:none}"
        ".card{background:#121212;border:1px solid #262626;border-radius:16px;padding:1.25rem}"
        ".meta{font-size:12px;color:#94a3b8;margin-bottom:1rem}.chk{display:flex;gap:8px;align-items:flex-start;font-size:13px;margin:.5rem 0 1rem}"
        ".chk input{width:auto;margin:2px 0 0}</style></head><body>"
        "<div class='card'><h2>HomecoreOS Setup &amp; Recovery</h2>"
        "<p class='meta'>UID: <code>%s</code> &middot; Firmware v%s<br>"
        "Board: <code>%s</code> (%s, BOOT=GPIO%d)<br>"
        "Pairing: <strong>%s</strong> &middot; Wi-Fi: <strong>%s</strong></p>"
        "<form method='post' action='/provision'>"
        "<label>What do you want to do?<select name='mode'>"
        "<option value='wifi_only'%s>Update Wi-Fi and/or website URL (keep pairing)</option>"
        "<option value='pair'%s>Pair a new controller</option>"
        "<option value='recover'>Recover / re-pair this controller with a recovery code</option>"
        "</select></label>"
        "<label>Wi-Fi SSID<input name='ssid' maxlength='63' value='%s' placeholder='HomeNetwork'></label>"
        "<label>Wi-Fi Password<input name='password' type='password' maxlength='63' placeholder='%s'></label>"
        "<label>HomecoreOS Website URL<input name='backend_url' required placeholder='https://your-worker.workers.dev' value='%s'></label>"
        "<label>6-Digit Pairing or Recovery Code (from the HomecoreOS website; leave blank for a Wi-Fi-only update)"
        "<input name='pair_code' maxlength='12' pattern='([0-9]{6})?' placeholder='123456'></label>"
        "<label class='chk'><input type='checkbox' name='phys_confirm' value='1'%s>"
        "<span>Confirm physical controller access for recovery re-pairing%s</span></label>"
        "<button type='submit'>Save and Restart</button>"
        "<p class='meta'>Saving restarts this board with every stored setting kept "
        "(board ID, rooms, sensors, switches, Nodes and pairing). A firmware update "
        "is never installed by this page &mdash; use HomecoreOS &rarr; Firmware &amp; Updates.</p>"
        "</form>"
        /* Live state + explicit retry. The board reports the *stage* that failed
         * (code expired, broker not configured, MQTT rejected, no uplink), which
         * is the difference between "generate a new code" and "your broker is
         * down". No secret is ever shown. */
        "<hr style='border-color:#262626;margin:1.25rem 0'>"
        "<h3 style='margin:0 0 .5rem'>Connection</h3>"
        "<div id='hcst' class='meta'>Checking&hellip;</div>"
        "<button type='button' id='hcrt' disabled>Retry pairing now</button>"
        "<p class='meta'>A retry reuses the code already stored on this board. If the code was refused permanently, generate a new one in HomecoreOS first.</p>"
        "<script>"
        "function hcShow(t){var m='Mode: '+t.mode+' &middot; Wi-Fi: '+(t.wifi_connected?'connected':'down')+' &middot; MQTT: '+(t.mqtt_connected?'connected':'down')+' &middot; '+(t.paired?'paired':'not paired');"
        "if(t.pairing_failing){m+='<br><strong>Pairing failed at '+t.pairing_stage+'</strong> (HTTP '+t.pairing_http_status+'). '+(t.pairing_message||'');"
        "m+=t.pairing_code_cleared?' <em>This code was refused permanently; generate a new one in HomecoreOS.</em>':' <em>The code was kept; retrying automatically.</em>';}"
        "var e=document.getElementById('hcst');if(e)e.innerHTML=m;var b=document.getElementById('hcrt');if(b)b.disabled=!t.pairing_retry_supported;}"
        "function hcPoll(){fetch('/api/recovery',{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){if(j&&j.status)hcShow(j.status);}).catch(function(){});}"
        "function hcRetry(){fetch('/api/recovery',{method:'POST',headers:{'Content-Type':'application/json'},body:'{\"command\":\"HC REPAIR {\\\"action\\\":\\\"retry_pairing\\\"}\"}'}).then(hcPoll).catch(function(){});}"
        "var rb=document.getElementById('hcrt');if(rb)rb.onclick=hcRetry;hcPoll();setInterval(hcPoll,5000);"
        "</script>"
        "</div></body></html>",
        uid,
        hc_get_runtime_fw_version(),
        HOMECORE_BOARD_SLUG,
        CONFIG_IDF_TARGET,
        HOMECORE_BOOT_BUTTON_GPIO,
        is_paired ? "Paired (Preserved)" : "Unpaired",
        s_connected ? "Connected" : (strlen(s_last_wifi_error) > 0 ? s_last_wifi_error : "Disconnected"),
        is_paired ? " selected" : "",
        is_paired ? "" : " selected",
        ssid_esc,
        (s_cfg_ref && strlen(s_cfg_ref->wifi_pass) > 0) ? "Leave blank to keep the saved password" : "Wi-Fi password",
        url_esc,
        phys_btn ? " checked" : "",
        phys_btn ? " (Recovery button verified)" : ""
    );
    if (page_len < 0 || (size_t)page_len >= page_cap) {
        /* Never serve half a page: the script at the end would be missing and
         * the form would silently stop working. */
        ESP_LOGE(TAG, "Setup page exceeded its %u-byte buffer", (unsigned)page_cap);
        free(page);
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Page too large");
        return ESP_FAIL;
    }

    httpd_resp_set_type(req, "text/html");
    esp_err_t res = httpd_resp_sendstr(req, page);
    free(page);
    return res;
}

static esp_err_t portal_post_handler(httpd_req_t *req) {
    char buf[1024];
    if (req->content_len <= 0 || req->content_len >= sizeof(buf)) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid form size");
        return ESP_FAIL;
    }
    size_t received = 0;
    while (received < req->content_len) {
        int count = httpd_req_recv(req, buf + received, req->content_len - received);
        if (count <= 0) {
            httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Incomplete form");
            return ESP_FAIL;
        }
        received += (size_t)count;
    }
    buf[received] = '\0';

    if (s_cfg_ref) {
        char mode[24] = {0};
        char ssid[64] = {0};
        char pass[64] = {0};
        char backend[192] = {0};
        char pair_code[16] = {0};
        char phys_confirm[8] = {0};

        extract_form_field(buf, "mode", mode, sizeof(mode));
        extract_form_field(buf, "ssid", ssid, sizeof(ssid));
        extract_form_field(buf, "password", pass, sizeof(pass));
        extract_form_field(buf, "backend_url", backend, sizeof(backend));
        extract_form_field(buf, "pair_code", pair_code, sizeof(pair_code));
        extract_form_field(buf, "phys_confirm", phys_confirm, sizeof(phys_confirm));

        /* One validation/classification for both page profiles (and the same
         * rules BLE provisioning follows): the portal never invents its own
         * idea of what a valid submission is. */
        hc_portal_form_input_t form_in;
        memset(&form_in, 0, sizeof(form_in));
        form_in.is_access = portal_is_access();
        form_in.is_paired = s_cfg_ref->paired;
        form_in.physical_confirmed = s_cfg_ref->physical_confirmed;
        form_in.mode = mode;
        form_in.ssid = ssid;
        form_in.password = pass;
        form_in.backend_url = backend;
        form_in.pair_code = pair_code;
        form_in.phys_confirm = phys_confirm;
        form_in.stored_backend_url = s_cfg_ref->backend_url;
        hc_portal_form_decision_t decision;
        hc_portal_evaluate_form(&form_in, &decision);

        if (!decision.ok) {
            /* The error text is a fixed string from the validator (never
             * user input), so it is safe to embed in the page. */
            char err_page[640];
            snprintf(
                err_page,
                sizeof(err_page),
                "<!doctype html><body style='font-family:sans-serif;padding:2rem;background:#0a0a0a;color:#fafafa'>"
                "<h2>Settings not saved</h2>"
                "<p>%.120s</p>"
                "<p><a href='/' style='color:#60a5fa'>Back to Setup</a></p></body></html>",
                decision.error
            );
            httpd_resp_set_status(req, "400 Bad Request");
            httpd_resp_set_type(req, "text/html");
            httpd_resp_sendstr(req, err_page);
            return ESP_OK;
        }

        if (strlen(ssid) > 0) {
            bool ssid_changed = (strcmp(s_cfg_ref->wifi_ssid, ssid) != 0);
            hc_copy_str(s_cfg_ref->wifi_ssid, sizeof(s_cfg_ref->wifi_ssid), ssid);
            if (strlen(pass) > 0 || ssid_changed) {
                hc_copy_str(s_cfg_ref->wifi_pass, sizeof(s_cfg_ref->wifi_pass), pass);
            }
        }
        if (strlen(backend) > 0) {
            /* Stored canonical: no trailing slash, scheme supplied when the user
             * typed a bare host. The validator already proved this value
             * normalises, so the stored value is always usable. */
            char normalized[192];
            if (hc_normalize_backend_url(backend, normalized, sizeof(normalized))) {
                hc_copy_str(s_cfg_ref->backend_url, sizeof(s_cfg_ref->backend_url), normalized);
            } else {
                ESP_LOGW(TAG, "Ignoring unusable backend URL from the setup page");
            }
        }
        hc_copy_str(s_cfg_ref->prov_transport, sizeof(s_cfg_ref->prov_transport), "softap");

        if (decision.is_pair) {
            // Pairing or recovery re-pairing: keep identity_key intact!
            hc_copy_str(s_cfg_ref->pending_pair_code, sizeof(s_cfg_ref->pending_pair_code), pair_code);
            s_cfg_ref->paired = false;
            s_cfg_ref->recovery_mode = decision.is_recover;
            if (strcmp(phys_confirm, "1") == 0 && !s_cfg_ref->physical_confirmed) {
                s_cfg_ref->physical_confirmed = true;
                hc_copy_str(s_cfg_ref->confirm_method, sizeof(s_cfg_ref->confirm_method), "local_portal");
            }
        }
        // Note: a repair (wifi_only) preserves s_cfg_ref->paired, mqtt_*,
        // device_api_token, identity_key, and local IO rules!

        hc_nvs_save_config(s_cfg_ref);
        apply_sta_config_and_connect(s_cfg_ref);
        s_portal_saved = true;
    }

    httpd_resp_set_type(req, "text/html");
    if (portal_is_access()) {
        /* Saving is not success: keep this page open and polling until the
         * cloud verifies the board (paired + MQTT + Worker heartbeat). */
        httpd_resp_sendstr(
            req,
            "<!doctype html><html><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            "<title>Attendly Reader Setup</title>"
            "<style>body{font-family:sans-serif;max-width:460px;margin:1.5rem auto;padding:1rem;background:#0a0a0a;color:#fafafa}"
            "button{width:100%;padding:.65rem;margin:.3rem 0 .8rem;border-radius:10px;border:none;background:#2563eb;color:#fff;font-weight:700;cursor:pointer}"
            ".card{background:#121212;border:1px solid #262626;border-radius:16px;padding:1.25rem}"
            ".meta{font-size:12px;color:#94a3b8;margin-bottom:1rem}</style></head><body>"
            "<div class='card'><h2>Saving &amp; connecting&hellip;</h2>"
            "<p class='meta'>Settings are saved on the board. This reader is now connecting to Wi-Fi and HomecoreOS &mdash; setup is only complete when HomecoreOS verifies the board. Keep this page open.</p>"
            "<div id='hcst' class='meta'>Connecting&hellip;</div>"
            "<div id='hcinfo' class='meta'></div>"
            "<button type='button' id='hcrt' disabled>Retry pairing now</button>"
            "<p class='meta'><a href='/' style='color:#60a5fa'>Back to setup form</a></p>"
            HC_ACCESS_STATUS_JS
            "</div></body></html>"
        );
    } else {
        httpd_resp_sendstr(
            req,
            "<!doctype html><html><body style='font-family:sans-serif;padding:2rem;background:#0a0a0a;color:#fafafa'>"
            "<h2>Saved. Restarting the connection&hellip;</h2>"
            "<p>Wi-Fi, the HomecoreOS website URL and any pairing/recovery code were saved. These are settings only &mdash; the board is not paired yet. It is reconnecting now and will re-join HomecoreOS with its existing board ID; devices, rooms, sensors, switches, Nodes and local automations are untouched.</p>"
            "<p>This temporary Wi-Fi network closes by itself once HomecoreOS confirms the board. You can disconnect from it now.</p>"
            "</body></html>"
        );
    }

    // The supervisor closes temporary interfaces only after cloud verification.
    return ESP_OK;
}

/* ------------------------------------------------------------------------- */
/* Unified recovery API (same JSON protocol as USB and BLE)                   */
/* ------------------------------------------------------------------------- */

static esp_err_t set_json_headers(httpd_req_t *req) {
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Headers", "Content-Type");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    return ESP_OK;
}

static esp_err_t portal_recovery_get_handler(httpd_req_t *req) {
    /* One response carries discovery + diagnostics so the browser needs a
     * single round trip: {"recovery": {…HELLO…}, "status": {…STATUS…}}. */
    char hello[HC_RECOVERY_RESPONSE_MAX];
    char status[HC_RECOVERY_RESPONSE_MAX];
    int hello_len = hc_recovery_handle_json("HC HELLO", hello, sizeof(hello));
    int status_len = hc_recovery_handle_json("HC STATUS", status, sizeof(status));
    if (hello_len <= 0 || status_len <= 0) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Recovery snapshot unavailable");
        return ESP_FAIL;
    }
    set_json_headers(req);
    httpd_resp_sendstr_chunk(req, "{\"recovery\":");
    httpd_resp_sendstr_chunk(req, hello);
    httpd_resp_sendstr_chunk(req, ",\"status\":");
    httpd_resp_sendstr_chunk(req, status);
    httpd_resp_sendstr_chunk(req, "}");
    httpd_resp_sendstr_chunk(req, NULL);
    return ESP_OK;
}

static esp_err_t portal_recovery_post_handler(httpd_req_t *req) {
    char buf[HC_RECOVERY_LINE_MAX + 64];
    if (req->content_len == 0 || req->content_len >= sizeof(buf)) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid recovery request size");
        return ESP_FAIL;
    }
    size_t total = 0;
    while (total < req->content_len) {
        int received = httpd_req_recv(req, buf + total, req->content_len - total);
        if (received <= 0) {
            if (received == HTTPD_SOCK_ERR_TIMEOUT) {
                continue;
            }
            httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Incomplete recovery request");
            return ESP_FAIL;
        }
        total += received;
    }
    buf[total] = '\0';

    /* The browser posts {"command":"HC REPAIR {…}"} so the exact same line
     * parser (and its guards) handles every transport. */
    char command[HC_RECOVERY_LINE_MAX + 8];
    if (!hc_rec_json_get_string(buf, "command", command, sizeof(command))) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Missing command");
        return ESP_FAIL;
    }
    char response[HC_RECOVERY_RESPONSE_MAX];
    int written = hc_recovery_handle_json(command, response, sizeof(response));
    if (written <= 0) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Recovery command failed");
        return ESP_FAIL;
    }
    set_json_headers(req);
    esp_err_t send_err = httpd_resp_sendstr(req, response);
    if (hc_recovery_restart_pending()) {
        /* Only restart once the browser has the ack; otherwise it would see a
         * dropped connection and report a failure that did not happen. */
        vTaskDelay(pdMS_TO_TICKS(300));
        hc_recovery_apply_pending_restart();
    }
    return send_err;
}

static esp_err_t portal_options_handler(httpd_req_t *req) {
    set_json_headers(req);
    httpd_resp_sendstr(req, "");
    return ESP_OK;
}

static void start_http_portal_server(void) {
    if (s_httpd) return;
    httpd_config_t httpd_cfg = HTTPD_DEFAULT_CONFIG();
    /* Each recovery request keeps two HC_RECOVERY_RESPONSE_MAX buffers (HELLO +
     * STATUS) on this task's stack, plus JSON escaping scratch. The default
     * 4096 is too tight for the full diagnostics answer. */
    httpd_cfg.stack_size = 6144;
    if (httpd_start(&s_httpd, &httpd_cfg) == ESP_OK) {
        httpd_uri_t get_root = {
            .uri = "/",
            .method = HTTP_GET,
            .handler = portal_get_handler,
        };
        httpd_uri_t post_prov = {
            .uri = "/provision",
            .method = HTTP_POST,
            .handler = portal_post_handler,
        };
        httpd_uri_t get_recovery = {
            .uri = "/api/recovery",
            .method = HTTP_GET,
            .handler = portal_recovery_get_handler,
        };
        httpd_uri_t post_recovery = {
            .uri = "/api/recovery",
            .method = HTTP_POST,
            .handler = portal_recovery_post_handler,
        };
        httpd_uri_t options_recovery = {
            .uri = "/api/recovery",
            .method = HTTP_OPTIONS,
            .handler = portal_options_handler,
        };
        httpd_register_uri_handler(s_httpd, &get_root);
        httpd_register_uri_handler(s_httpd, &post_prov);
        httpd_register_uri_handler(s_httpd, &get_recovery);
        httpd_register_uri_handler(s_httpd, &post_recovery);
        httpd_register_uri_handler(s_httpd, &options_recovery);
    }
}

static void wifi_event_handler(
    void *arg,
    esp_event_base_t event_base,
    int32_t event_id,
    void *event_data
) {
    (void)arg;
    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_START) {
        if (s_cfg_ref && strlen(s_cfg_ref->wifi_ssid) > 0) {
            esp_wifi_connect();
        }
    } else if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_DISCONNECTED) {
        s_connected = false;
        wifi_event_sta_disconnected_t *disc = (wifi_event_sta_disconnected_t *)event_data;
        uint8_t reason = disc ? disc->reason : 0;
        if (reason == WIFI_REASON_AUTH_FAIL || reason == WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT) {
            hc_copy_str(s_last_wifi_error, sizeof(s_last_wifi_error), "Wi-Fi authentication failed");
        } else if (reason == WIFI_REASON_NO_AP_FOUND) {
            hc_copy_str(s_last_wifi_error, sizeof(s_last_wifi_error), "Wi-Fi network not found");
        } else {
            snprintf(s_last_wifi_error, sizeof(s_last_wifi_error), "Wi-Fi disconnected (reason=%u)", reason);
        }

        // Exponential backoff reconnect: 2s -> 4s -> 8s -> 16s -> 32s -> max 60s
        // Saved Wi-Fi credentials are NEVER cleared on disconnect!
        if (s_cfg_ref && strlen(s_cfg_ref->wifi_ssid) > 0 && s_retry_timer) {
            uint32_t delay_ms = hc_prov_wifi_backoff_ms((uint32_t)s_retry_num);
            s_retry_num++;
            esp_timer_stop(s_retry_timer);
            esp_timer_start_once(s_retry_timer, (uint64_t)delay_ms * 1000ULL);
            /* The error string itself is reported through the heartbeat and the
             * recovery snapshot; repeating it on every backoff step would be a
             * line per retry for the whole outage. */
            if (s_retry_num <= HC_WIFI_RETRY_LOG_LIMIT) {
                ESP_LOGW(TAG, "%s; retrying in %ums", s_last_wifi_error, (unsigned)delay_ms);
            } else {
                ESP_LOGD(TAG, "%s; retry #%d in %ums", s_last_wifi_error, s_retry_num, (unsigned)delay_ms);
            }
        }
    } else if (event_base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *event = (ip_event_got_ip_t *)event_data;
        ESP_LOGI(TAG, "Connected with IP: " IPSTR, IP2STR(&event->ip_info.ip));
        s_retry_num = 0;
        s_connected = true;
        s_last_wifi_error[0] = '\0';
        if (s_wifi_event_group) {
            xEventGroupSetBits(s_wifi_event_group, WIFI_CONNECTED_BIT);
        }
    }
}

static void ensure_wifi_stack_initialized(void) {
    if (s_stack_inited) return;
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());

    s_wifi_event_group = xEventGroupCreate();
    s_sta_netif = esp_netif_create_default_wifi_sta();
    s_ap_netif = esp_netif_create_default_wifi_ap();
    (void)s_sta_netif;
    (void)s_ap_netif;

    wifi_init_config_t init_cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init_cfg));

    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        WIFI_EVENT, ESP_EVENT_ANY_ID, &wifi_event_handler, NULL, NULL
    ));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        IP_EVENT, IP_EVENT_STA_GOT_IP, &wifi_event_handler, NULL, NULL
    ));

    esp_timer_create_args_t retry_args = {
        .callback = &retry_timer_cb,
        .name = "hc_wifi_retry",
    };
    ESP_ERROR_CHECK(esp_timer_create(&retry_args, &s_retry_timer));

    s_stack_inited = true;
}

esp_err_t hc_wifi_start_portal_ap(homecore_config_t *cfg) {
    s_cfg_ref = cfg;
    ensure_wifi_stack_initialized();
    if (cfg) {
        hc_nvs_ensure_setup_pin(cfg);
    }

    uint8_t mac[6] = {0};
    esp_read_mac(mac, ESP_MAC_WIFI_STA);

    wifi_config_t ap_cfg = {0};
    snprintf((char *)ap_cfg.ap.ssid, sizeof(ap_cfg.ap.ssid), "HomecoreOS-Setup-%02X%02X", mac[4], mac[5]);
    ap_cfg.ap.ssid_len = strlen((const char *)ap_cfg.ap.ssid);
    ap_cfg.ap.channel = 1;
    ap_cfg.ap.max_connection = 4;
    ap_cfg.ap.authmode = WIFI_AUTH_OPEN;

    const bool has_sta = (cfg && strlen(cfg->wifi_ssid) > 0);
    s_ap_active = true;
    ESP_ERROR_CHECK(esp_wifi_set_mode(has_sta ? WIFI_MODE_APSTA : WIFI_MODE_AP));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &ap_cfg));
    if (!s_sta_started) {
        if (has_sta) {
            wifi_config_t sta_cfg = {0};
            hc_copy_str((char *)sta_cfg.sta.ssid, sizeof(sta_cfg.sta.ssid), cfg->wifi_ssid);
            hc_copy_str((char *)sta_cfg.sta.password, sizeof(sta_cfg.sta.password), cfg->wifi_pass);
            sta_cfg.sta.threshold.authmode =
                strlen(cfg->wifi_pass) > 0 ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
            ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &sta_cfg));
        }
        s_sta_started = true;
        ESP_ERROR_CHECK(esp_wifi_start());
    }

    start_http_portal_server();
    /* One line, once per AP bring-up. It is logged at WARN so the browser's
     * post-flash serial reader sees it even when the user lowered the console
     * log level to ERROR-only during a flash. */
    ESP_LOGW(
        TAG,
        "[HC_SETUP] BOARD=%s AP_SSID=%s URL=http://192.168.4.1 RECOVERY_API=/api/recovery",
        HOMECORE_BOARD_SLUG,
        (char *)ap_cfg.ap.ssid
    );
    return ESP_OK;
}

esp_err_t hc_wifi_apply_new_credentials(homecore_config_t *cfg, const char *ssid, const char *pass) {
    if (!cfg || !ssid || strlen(ssid) == 0) return ESP_ERR_INVALID_ARG;
    s_cfg_ref = cfg;
    hc_copy_str(cfg->wifi_ssid, sizeof(cfg->wifi_ssid), ssid);
    hc_copy_str(cfg->wifi_pass, sizeof(cfg->wifi_pass), pass ? pass : "");
    hc_nvs_save_config(cfg);

    ensure_wifi_stack_initialized();
    apply_sta_config_and_connect(cfg);
    return ESP_OK;
}

esp_err_t hc_wifi_start(homecore_config_t *cfg, bool allow_ap_portal) {
    s_cfg_ref = cfg;
    ensure_wifi_stack_initialized();

    const bool has_sta_cfg = (cfg && strlen(cfg->wifi_ssid) > 0 && strlen(cfg->backend_url) > 0);
    if (allow_ap_portal) {
        hc_wifi_start_portal_ap(cfg);
        if (!has_sta_cfg) {
            return ESP_ERR_NOT_FOUND;
        }
    } else {
        apply_sta_config_and_connect(cfg);
    }

    EventBits_t bits = xEventGroupWaitBits(
        s_wifi_event_group,
        WIFI_CONNECTED_BIT,
        pdFALSE,
        pdFALSE,
        pdMS_TO_TICKS(allow_ap_portal ? 5000 : 10000)
    );

    if (bits & WIFI_CONNECTED_BIT) {
        return ESP_OK;
    }

    // In NORMAL mode (already paired & configured), NEVER open setup AP automatically
    // when the router is temporarily offline; STA exponential-backoff retry stays active.
    return ESP_FAIL;
}

#endif /* HOMECORE_HAS_WIFI */
