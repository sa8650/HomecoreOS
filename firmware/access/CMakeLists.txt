cmake_minimum_required(VERSION 3.16)

# HomecoreOS-Access: Dedicated Access & Attendance Project Firmware
# Reuses the HomecoreOS connectivity foundation (Wi-Fi, BLE Security 1,
# SoftAP Setup/Recovery, Pairing, TLS MQTT, Board Log, Dual-OTA Rollback)
# with an independent project application layer (SPI RC522, PWM Buzzer,
# Optional I2C Display, Cloud-Authoritative Scan & Enrollment Protocol).

if(NOT DEFINED PROJECT_VER)
    set(PROJECT_VER "1.0.0")
endif()

add_compile_definitions(HOMECORE_FIRMWARE_FAMILY="homecoreos-access")

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(homecoreos-access)
