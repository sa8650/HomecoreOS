if(IDF_TARGET STREQUAL "esp32h2")
    message(FATAL_ERROR "ESP32-H2 lacks integrated Wi-Fi and is excluded from HomecoreOS-Access.")
endif()

set(HC_SHARED_MAIN "${CMAKE_CURRENT_SOURCE_DIR}/../../main")
set(HC_GENERATED_DIR "${CMAKE_CURRENT_BINARY_DIR}/generated")
file(MAKE_DIRECTORY "${HC_GENERATED_DIR}")

set(HC_SELECTED_BOARD_SLUG "${CONFIG_HOMECORE_BOARD_SLUG}")
if(NOT HC_SELECTED_BOARD_SLUG)
    set(HC_SELECTED_BOARD_SLUG "esp32-s3-devkitc-1-n16r8")
endif()

execute_process(
    COMMAND python3 "${CMAKE_CURRENT_SOURCE_DIR}/../../scripts/generate_board_capabilities.py"
            --slug "${HC_SELECTED_BOARD_SLUG}" --out-dir "${HC_GENERATED_DIR}"
    RESULT_VARIABLE HC_CAPABILITY_GEN_RESULT
    OUTPUT_VARIABLE HC_CAPABILITY_GEN_OUTPUT
    ERROR_VARIABLE HC_CAPABILITY_GEN_ERROR
)
if(NOT HC_CAPABILITY_GEN_RESULT EQUAL 0)
    message(FATAL_ERROR "Board capability generation failed: ${HC_CAPABILITY_GEN_ERROR}")
endif()

set(ACCESS_REQUIRES
    nvs_flash
    esp_netif
    esp_event
    esp_wifi
    esp_http_server
    esp_http_client
    esp_https_ota
    mqtt
    json
    driver
    app_update
    mbedtls
    esp_timer
)

if(NOT IDF_TARGET STREQUAL "esp32s2")
    list(APPEND ACCESS_REQUIRES bt)
endif()

idf_component_register(
    SRCS
        "access_main.c"
        "access_logic.c"
        "access_progress.c"
        "attendance_policy.c"
        "offline_queue.c"
        "offline_queue_flash.c"
        "offline_batch_id.c"
        "rc522_driver.c"
        "access_buzzer.c"
        "access_display.c"
        "access_config_bridge.c"
        "access_mqtt.c"
        "${HC_SHARED_MAIN}/nvs_store.c"
        "${HC_SHARED_MAIN}/wifi_portal.c"
        "${HC_SHARED_MAIN}/url_normalize.c"
        "${HC_SHARED_MAIN}/ble_provisioning.c"
        "${HC_SHARED_MAIN}/ble_protocol_logic.c"
        "${HC_SHARED_MAIN}/provisioning_logic.c"
        "${HC_SHARED_MAIN}/portal_form_logic.c"
        "${HC_SHARED_MAIN}/pairing_client.c"
        "${HC_SHARED_MAIN}/pairing_logic.c"
        "${HC_SHARED_MAIN}/runtime_health.c"
        "${HC_SHARED_MAIN}/ota_boot_logic.c"
        "${HC_SHARED_MAIN}/ota_manager.c"
        "${HC_SHARED_MAIN}/connectivity_logic.c"
        "${HC_SHARED_MAIN}/recovery_logic.c"
        "${HC_SHARED_MAIN}/recovery_console.c"
    INCLUDE_DIRS "." "${HC_GENERATED_DIR}" "${HC_SHARED_MAIN}" "${HC_SHARED_MAIN}/generated"
    REQUIRES ${ACCESS_REQUIRES}
)
