#pragma once

#include <stdbool.h>
#include "homecore_config.h"

#ifdef __cplusplus
extern "C" {
#endif

bool hc_access_mqtt_consume_hw_test_request(char *out_req_id, size_t max_len);

#ifdef __cplusplus
}
#endif
