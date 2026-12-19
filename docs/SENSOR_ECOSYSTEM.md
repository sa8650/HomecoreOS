# HomecoreOS sensor ecosystem (physical modules → measurements)

This document describes the **current** implementation. Hardware status is
deliberately conservative: `implemented_unverified` means the driver is
compiled and host-tested where possible, **not** that it has been tested on a
physical sensor. No driver in this repository is marked `bench_verified`.

## HC-SR04 water-tank monitoring

The `hc_sr04` driver exposes only `distance_hc_sr04` in millimeters. It is a
GPIO TRIG/ECHO module, compiled for ESP32-family targets that run the ESP-IDF
controller firmware; it is deliberately not part of the separate ESP8266 build.
The existing analog `water_level` ADC driver remains unchanged and continues to
represent conductive analog water-level strips.

### Wiring and sensor setup

Use the existing User Console → Sensors → Add Sensor / Edit Sensor modal and
select **HC-SR04**. Its conditional Water Tank Configuration accepts vertical
cylinder, rectangular/square, horizontal cylinder, or custom/unknown shapes.
Capacity, dimensions and mounting offset are all optional; Automatic Mode can
learn a relative range with no geometry entered. TRIG and ECHO are separately
selected through the normal board GPIO picker, must differ, and are checked
against board pin capability/restriction rules (TRIG digital output, ECHO
digital input).

- HC-SR04 VCC → regulated 5V and GND → common ground.
- TRIG → selected ESP32 digital-output GPIO.
- ECHO → selected ESP32 digital-input GPIO **through an external voltage
divider or a suitable level shifter**. Typical HC-SR04 ECHO is 5V; ESP32 GPIO
is not 5V tolerant. Never connect ECHO directly to the ESP32.

Firmware emits the raw echo distance only. Trigger pulse, bounded echo timing,
range checks, cache and timeout/error reporting are implemented in the shared
ESP-IDF sensor driver. No water percentage, tank geometry or volume calculation
is performed on the controller.

### Adaptive calibration and volume

The Worker validates the authenticated board/sensor binding and accepts only
20–4000 mm samples for `distance_hc_sr04`. It keeps a short median filter and
requires a repeated stable cluster before adopting new extrema; isolated spikes
cannot move learned bounds. Shorter distance means a higher level. A usable
observed range first produces a **Provisional** relative percentage; sufficient
stable samples and repeated reversals promote it to **Learned**. Before a usable
range exists the UI shows raw distance and **Learning**, never an invented
percentage or liters. Observed extrema are stored separately from confirmed
physical empty/full endpoints; the latter remain unconfirmed unless a future
explicit verification feature is used. Calibration and alert hysteresis persist
in `water_tank_calibrations` across Worker restarts. Manual recalibration resets
the range to Learning. Changing shape, dimensions or mounting offset resets the
adaptive range for safe relearning; unrelated edits preserve it.

Volume is shown only when the shape's required dimensions are present **and**
the sensor-to-internal-top mounting offset has been measured (zero is valid for
a sensor flush with the tank interior top). This lets the backend derive actual
fill depth from the raw distance rather than treating unconfirmed observed
AWLC boundaries as physical empty/full endpoints. Vertical cylinders use
circular cross-section times physical fill height; rectangular tanks use
length × width × fill height; horizontal cylinders use the circular segment
area `r² acos((r-h)/r) - (r-h)√(2rh-h²)`. A configured capacity may scale the
geometric proportion. Missing offset/dimensions or unknown geometry never
produces fabricated liters, even when a relative percentage is available. Low/high alerts only run when a valid calibrated
percentage exists and use five-point hysteresis plus notification deduplication.

## Architecture

The registry (`packages/shared/src/sensor-drivers.ts`) keeps three concepts
separate:

1. **Category** — logical grouping for the picker (`climate`, `motion`,
   `water`, `energy`, ...). It makes no hardware claim.
2. **Hardware model / physical driver** — one driver entry with supported
   models, protocol family, compiled-driver Kconfig flag and authoritative
   pin/peripheral resources.
3. **Measurement entities** — individual `sensors` rows (and their IDs,
   automations and telemetry history). Several entities may reference one
   physical module via `physical_sensor_instances` and `physical_sensor_id`.

Representative multi-measurement modules:

| Driver | Models / protocol family | Measurements |
| --- | --- | --- |
| `dht22` / `dht11` | DHT22/AM2302 vs DHT11, shared single-wire protocol, model-specific decoding | temperature + humidity |
| `sht3x` | SHT30/SHT31/SHT35, one I²C protocol with CRC-8 | temperature + humidity |
| `bme280` | BME280 I²C | temperature + humidity + pressure |
| `pzem004t` | planned only | voltage + current + power + energy |
| `ina219` | INA219 I²C | bus voltage + current + power |
| `ina226` | INA226 I²C | voltage + current + power + estimated energy |

`LD2450` and `PZEM-004T` are **catalog-only (`planned`)**: they are excluded
from generated/hashed firmware manifests and cannot be advertised as compiled
support. `SCT-013` is planned because the required burden resistor and bias
conditioning are not implemented. `MQ-2`/`MQ-135` report uncalibrated
qualitative `%FS` only and are **not** safety-rated gas or fire alarms.

## Pin and peripheral allocation

Every driver declares roles (`i2c_sda`/`i2c_scl`, `uart_tx`/`uart_rx`,
`spi_sclk`/`spi_cs`, `onewire`, `adc`, `gpio_in`/`gpio_out`/
`gpio_bidirectional`, pulse/interrupt), required pin capabilities and sharing
semantics:

- I²C: both pins on the same documented bus; unique 7-bit addresses per bus;
  sibling measurement entities of one physical module may share the address.
- 1-Wire: shared data pin for DS18B20 probes; distinct buses are rejected.
- UART/SPI: no multiplexing. SPI clock/data lines can be shared only with
  independent CS pins; conflicting pins are rejected.
- ADC: channel and ESP8266 single-A0 constraint enforced.
- Reserved/flash/PSRAM/strapping/BOOT/USB/JTAG/onboard pins are rejected by
  board policy; unused safe GPIOs remain selectable.

Frontend (`board-pin-helpers.ts`, `gpio-pin-selector.ts`), Worker
(`sensor-compatibility.ts`, `routes/devices.ts`) and the shared validators use
the same declarations. Invalid assignments are rejected server-side with
explanations in the API response.

## Firmware

ESP32 (ESP-IDF) implementation in `firmware/main/`:

- DHT11/DHT22, DS18B20, BME280, SHT3x, AHT20, TMP117, LD2410, VEML7700,
  SGP30, INA219/INA226, water leak/level, capacitive soil moisture, rain,
  PIR/reed, ADC voltage, MQ-2/MQ-135.
- Host-testable decoders live in `sensor_driver_logic.c`; `firmware/test`
  covers checksums, CRC, fixed-point conversions and driver resolution.
- Per-device model/limitations caching, lazy shared bus init, cached samples
  per physical read and safe release of UART/ADC resources.
- New drivers are opt-in through Kconfig. 4 MB board overlays keep the original
  seven-driver baseline; larger overlays enable the expanded compiled set.
  Manifest generation derives compiled drivers from these flags.

ESP8266 (`firmware/esp8266/`) is a **separate PlatformIO/Arduino target**,
never built with ESP-IDF. It supports DHT11/DHT22, DS18B20, BME280, SHT3x,
AHT20, BH1750, VEML7700, PIR, reed, ADC voltage, leak/level/soil/rain. It uses
documented NodeMCU defaults (I²C SDA GPIO4/SCL GPIO5, ADC A0), has no BLE, no
UART-heavy drivers, no LD2410/INA/SGP30 and caps configuration at eight
modules. Its own board profile/manifest is verified separately from ESP32.

## Database / API compatibility

Migration `0009_physical_sensor_instances.sql` adds physical module identity
and `sensors.driver_config`, backfills one physical module per legacy binding
and references it from existing sensors. No sensor ID, `sensor_type`, device,
automation or telemetry row is deleted or reset. Existing APIs remain
backward-compatible; new endpoints are additive:

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/sensors/physical-instances?boardInstanceId=` | List physical modules and linked measurement entities |
| POST | `/api/sensors/physical-instances` | Validate and create a physical module binding |
| PATCH | `/api/sensors/physical-instances/:id` | Update informational/model data |
| DELETE | `/api/sensors/physical-instances/:id` | Soft-delete only when no measurement entities remain |

Sensor create/update accepts `driverId`, `model`, `resources` and
`physicalSensorId`; passing `physicalSensorId` attaches a new measurement to
an existing physical module rather than duplicating its hardware binding.

## Wiring diagrams

Diagrams are generated from the selected driver's resource declaration, the
configured pins and **documented board facts** only. They show roles and signal
direction, shared buses and sibling modules. The UI distinguishes configured
(logical) connections from physically verified wiring, and warns about level
mismatches, required external parts (pull-ups, burden resistors, dividers) and
missing board documentation. No voltage/current rating or board pinout is
invented.

## Hardware verification status

All newly added drivers are `implemented_unverified`. Physical bench testing,
long-run stability, MQ calibration and PZEM/LD2450 protocol work remain open.
Do not relabel any driver `bench_verified` until real hardware has been tested.
