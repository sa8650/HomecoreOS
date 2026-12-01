#pragma once

#include <stdbool.h>
#include "homecore_config.h"

#ifdef __cplusplus
extern "C" {
#endif

bool hc_access_mqtt_consume_hw_test_request(char *out_req_id, size_t max_len);

/**
 * One-shot flag: a `config/snapshot` (or `sync_config` command) arrived, so
 * the main loop should re-fetch the offline bootstrap (attendance policy +
 * active-user authorization cache) immediately instead of waiting for the
 * 10-minute refresh. Consuming the flag clears it.
 */
bool hc_mqtt_consume_bootstrap_request(void);

#ifdef __cplusplus
}
#endif
