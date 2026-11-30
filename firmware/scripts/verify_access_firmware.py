#!/usr/bin/env python3
"""Verify HomecoreOS-Access dedicated firmware configuration, board matrix, and manifests.

Enforces:
  1. Excluded chips (esp8266, esp32h2, esp32h21, esp32h4, esp32p4) are never
     included in the HomecoreOS-Access build matrix.
  2. Every compatible ESP-IDF Wi-Fi + MQTT board in the canonical capability
     registry has a matching `.sdkconfig` overlay and valid partition table.
  3. `firmware/access/partitions/*.csv` stays byte-for-byte identical to
     `firmware/partitions/*.csv` so OTA offsets never drift.
  4. `firmware/access/` declares `project(homecoreos-access)` and
     `HOMECORE_FIRMWARE_FAMILY="homecoreos-access"`.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import importlib
import pathlib
import re
import sys

REPO = pathlib.Path(__file__).resolve().parents[2]
REGISTRY = REPO / "packages/shared/src/board-capabilities.data.json"
ACCESS_DIR = REPO / "firmware/access"
BOARDS_DIR = REPO / "firmware/boards"
MAIN_PARTITIONS = REPO / "firmware/partitions"
ACCESS_PARTITIONS = ACCESS_DIR / "partitions"

EXCLUDED_CHIPS = {"esp8266", "esp32h2", "esp32h21", "esp32h4", "esp32p4"}

# File extensions of maintained source/configuration files that the
# ESP-NOW scan applies to. Build outputs, generated headers, linker maps,
# binaries and other ESP-IDF-generated artifacts are intentionally excluded
# because they can contain ESP-NOW references from ESP-IDF itself even though
# Attendly never uses ESP-NOW.
MAINTAINED_EXTENSIONS = {
    ".c",
    ".h",
    ".cmake",
    ".txt",  # CMakeLists.txt, Kconfig.projbuild
    ".py",
    ".json",
    ".csv",
    ".md",
    ".sdkconfig",  # board sdkconfig overlays under firmware/boards/
}

# Exact filenames that always denote generated/build output and must never be
# scanned for ESP-NOW references.
GENERATED_EXACT_NAMES = {
    "build.ninja",
    "sdkconfig",
    "sdkconfig.h",
    "sdkconfig.old",
    "sdkconfig.version",
    "kconfig_menus.json",
    "compile_commands.json",
    "flasher_args.json",
    "flash_args",
    "app_description.json",
}

# Name prefixes that denote generated/build output.
GENERATED_NAME_PREFIXES = ("gen_", "_generic.", "_periph.")

# Directory name components that denote build/generated output.
GENERATED_DIR_COMPONENTS = (
    "build",
    "generated",
    ".git",
    "__pycache__",
)


def is_maintained_source_file(path: pathlib.Path) -> bool:
    """Return True if `path` is a maintained source/config file worth scanning.

    Generated build outputs, ESP-IDF-generated configuration, binaries,
    linker maps and similar artifacts are excluded: they can legitimately
    contain ESP-NOW references from ESP-IDF itself even though Attendly
    never uses ESP-NOW.
    """
    # Skip anything inside a build/generated directory.
    parts = path.parts
    for comp in GENERATED_DIR_COMPONENTS:
        if comp in parts:
            return False

    name = path.name
    # Skip generated files by exact name match.
    if name in GENERATED_EXACT_NAMES:
        return False

    # Skip generated files by name prefix.
    for prefix in GENERATED_NAME_PREFIXES:
        if name.startswith(prefix):
            return False

    # Only scan maintained source/config extensions.
    if path.suffix not in MAINTAINED_EXTENSIONS:
        # Some maintained config files use non-standard extensions (or none).
        if name.startswith("Kconfig") or name == "CMakeLists.txt":
            pass
        elif name.startswith("sdkconfig.defaults"):
            pass
        else:
            return False

    # sdkconfig / sdkconfig.version / sdkconfig.old are build outputs.
    # sdkconfig.defaults* is maintained configuration.
    if name == "sdkconfig":
        return False
    if name.startswith("sdkconfig.") and not name.startswith("sdkconfig.defaults"):
        return False

    return True


def resolve_compatible_access_boards() -> list[dict]:
    data = json.loads(REGISTRY.read_text(encoding="utf-8"))
    compatible: list[dict] = []
    for board in data["boards"]:
        slug = board["board_id"]
        chip = board["chip_target"]
        fw = board["firmware"]
        radio = board["radio"]
        mem = board["memory"]
        if chip in EXCLUDED_CHIPS:
            continue
        if fw.get("framework") != "esp_idf":
            continue
        if not (radio.get("wifi") and radio.get("mqtt")):
            continue
        sdk_ver = str(fw.get("sdk_version", "esp-idf v5.4")).replace("esp-idf ", "").strip() or "v5.4"
        flash_mb = int(mem.get("flash_mb", 4))
        part_scheme = (
            "dual_ota_16mb"
            if flash_mb >= 16
            else ("dual_ota_8mb" if flash_mb >= 8 else "dual_ota_4mb")
        )
        compatible.append(
            {
                "board_slug": slug,
                "chip_family": chip,
                "idf_version": sdk_ver,
                "flash_mb": flash_mb,
                "partition_scheme": part_scheme,
            }
        )
    return compatible


def verify_access_tree() -> list[str]:
    errors: list[str] = []

    # Lock discipline is checked here, not in CI only, so `verify_access_firmware`
    # remains the single command that certifies the Access firmware. A
    # self-deadlock freezes a reader silently, so it must never depend on a
    # separate job someone has to remember to add.
    locking = importlib.import_module("verify_access_locking")
    for finding in locking.collect_findings():
        errors.append(f"access lock discipline: {finding.render()}")

    cmake_file = ACCESS_DIR / "CMakeLists.txt"
    if not cmake_file.exists():
        errors.append("missing firmware/access/CMakeLists.txt")
    else:
        txt = cmake_file.read_text(encoding="utf-8")
        if "project(homecoreos-access)" not in txt:
            errors.append("firmware/access/CMakeLists.txt must declare project(homecoreos-access)")
        if 'HOMECORE_FIRMWARE_FAMILY="homecoreos-access"' not in txt:
            errors.append("firmware/access/CMakeLists.txt must define HOMECORE_FIRMWARE_FAMILY=\"homecoreos-access\"")

    required_sources = [
        "access_main.c",
        "access_logic.c",
        "access_logic.h",
        "rc522_driver.c",
        "rc522_driver.h",
        "access_buzzer.c",
        "access_buzzer.h",
        "access_display.c",
        "access_display.h",
        "access_config_bridge.c",
        "access_config_bridge.h",
        "access_mqtt.c",
        "access_mqtt.h",
        "Kconfig.projbuild",
        "CMakeLists.txt",
    ]
    for name in required_sources:
        if not (ACCESS_DIR / "main" / name).exists():
            errors.append(f"missing firmware/access/main/{name}")

    # Provisioning must run on the shared supervisor, not a second implementation.
    # These assertions exist because the original Access loop started MQTT and
    # reported "paired" straight after the HTTP claim, and closed the setup AP
    # before the broker had accepted the credentials.
    access_cmake = ACCESS_DIR / "main" / "CMakeLists.txt"
    if access_cmake.exists():
        cmake_txt = access_cmake.read_text(encoding="utf-8")
        for shared in ("provisioning_logic.c", "ble_provisioning.c", "wifi_portal.c", "pairing_client.c"):
            if shared not in cmake_txt:
                errors.append(f"firmware/access/main/CMakeLists.txt must compile the shared {shared}")
        for own in ("access_progress.c", "url_normalize.c"):
            if own not in cmake_txt:
                errors.append(f"firmware/access/main/CMakeLists.txt must compile {own}")

    # Every shared source that is compiled into a firmware component must be
    # listed. A source file that exists but is not in SRCS compiles to nothing,
    # which only surfaces as an "undefined reference" at the very last link
    # step of every board build — expensive, and easily missed because no host
    # test links the real component. (`verify_firmware_includes.py` covers the
    # sibling failure: a source that *is* compiled but cannot see the
    # declaration of what it calls.)
    for component_dir in (REPO / "firmware/main", ACCESS_DIR / "main"):
        cmake = component_dir / "CMakeLists.txt"
        if not cmake.exists():
            continue
        cmake_text = cmake.read_text(encoding="utf-8")
        # Match actual SRCS entries (quoted "name.c" or ${HC_SHARED_MAIN}/name.c),
        # not a bare substring: mentioning a file in a comment must not pass.
        registered = set(re.findall(r'"([\w.]+\.c)"', cmake_text))
        registered |= set(re.findall(r"\$\{HC_SHARED_MAIN\}/([\w.]+)", cmake_text))
        for source in sorted(component_dir.glob("*.c")):
            if source.name not in registered:
                errors.append(
                    f"{component_dir.name}/CMakeLists.txt does not compile {source.name} "
                    f"(a missing SRCS entry only fails at link time)"
                )
        # Shared sources referenced via ${HC_SHARED_MAIN} must resolve to real files.
        for shared_ref in re.findall(r"\$\{HC_SHARED_MAIN\}/([\w.]+)", cmake_text):
            if not (REPO / "firmware/main" / shared_ref).exists():
                errors.append(
                    f"{component_dir.name}/CMakeLists.txt references missing shared source {shared_ref}"
                )

    access_main = ACCESS_DIR / "main" / "access_main.c"
    if access_main.exists():
        main_txt = access_main.read_text(encoding="utf-8")
        required_contract = {
            "hc_prov_tick": "the shared provisioning state machine",
            "hc_prov_plan_interfaces": "the shared interface plan (open both / close both)",
            "hc_ble_prov_consume_pending_apply": "the shared BLE credential apply hook",
            "hc_wifi_take_portal_saved": "the shared local-page save signal",
            "hc_prov_wifi_backoff_ms": "bounded pairing retry backoff",
            "access_progress.h": "provisioning stage reporting",
        }
        for symbol, why in required_contract.items():
            if symbol not in main_txt:
                errors.append(f"access_main.c must use {symbol} ({why})")
        if "hc_mqtt_is_connected()" not in main_txt:
            errors.append("access_main.c must gate 'paired' on MQTT connectivity")
        if "hc_http_post_heartbeat" not in main_txt:
            errors.append("access_main.c must verify the board with a Worker heartbeat")
        # Scan delivery is a single authoritative HTTPS operation. An MQTT
        # copy of the scan event has no Worker consumer and could only
        # create duplicate attendance records, so it must stay removed.
        if "hc_access_mqtt_publish_project_event" in main_txt:
            errors.append(
                "access_main.c must not publish scan events over MQTT; "
                "POST /api/device/project/scan is the single authoritative path"
            )

    # --- Attendly connectivity: direct cloud only, no ESP-NOW -------------
    # HomecoreOS-Access connects Wi-Fi -> HTTPS pairing -> EMQX MQTT/TLS ->
    # Worker heartbeat. It must never link the smart-home ESP-NOW transport,
    # the Controller/Node role runtime, or carry ESP-NOW configuration.
    #
    # Only maintained source/config files are scanned. ESP-IDF-generated
    # build outputs (build.ninja, sdkconfig.h, linker maps, binaries, etc.)
    # are excluded because they can contain ESP-NOW references from ESP-IDF
    # itself even though Attendly never uses ESP-NOW.
    for path in sorted(ACCESS_DIR.rglob("*")):
        if not path.is_file() or not is_maintained_source_file(path):
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="strict")
        except (UnicodeDecodeError, OSError):
            continue
        lowered = text.lower()
        for token in ("espnow", "esp_now", "esp-now"):
            if token in lowered:
                errors.append(
                    f"{path.relative_to(REPO)} contains an ESP-NOW reference ({token!r}); "
                    "HomecoreOS-Access must use direct Wi-Fi/MQTT connectivity only"
                )
                break

    if access_cmake.exists():
        for forbidden in ("espnow_link.c", "role_runtime.c"):
            if forbidden in cmake_txt:
                errors.append(
                    f"firmware/access/main/CMakeLists.txt must not compile {forbidden}; "
                    "the Access image links no ESP-NOW transport or Controller/Node role runtime"
                )
        if "portal_form_logic.c" not in cmake_txt:
            errors.append("firmware/access/main/CMakeLists.txt must compile the shared portal_form_logic.c")

    kconfig = ACCESS_DIR / "main" / "Kconfig.projbuild"
    if kconfig.exists():
        kconfig_txt = kconfig.read_text(encoding="utf-8")
        for symbol in ("HOMECORE_ROLE_DEFAULT", "HOMECORE_ESPNOW_CHANNEL"):
            if symbol in kconfig_txt:
                errors.append(
                    f"firmware/access/main/Kconfig.projbuild must not define {symbol}; "
                    "Attendly boards have no Controller/Node role or ESP-NOW channel"
                )

    # The Access role bridge must report "access", never "controller"/"node",
    # so a project board can never be mistaken for a smart-home board.
    bridge = ACCESS_DIR / "main" / "access_config_bridge.c"
    if bridge.exists():
        bridge_txt = bridge.read_text(encoding="utf-8")
        if '"role", "access"' not in bridge_txt:
            errors.append('access_config_bridge.c must report heartbeat role "access"')
        if '"role", "controller"' in bridge_txt or '"role", "node"' in bridge_txt:
            errors.append("access_config_bridge.c must never report a Controller/Node role")

    # The shared local portal must render the Attendly Reader profile for the
    # Access family (and the shared form validator must be compiled in).
    portal = REPO / "firmware/main/wifi_portal.c"
    if portal.exists():
        portal_txt = portal.read_text(encoding="utf-8")
        if "Attendly Reader Setup" not in portal_txt:
            errors.append("firmware/main/wifi_portal.c must render the Attendly Reader Setup page for HomecoreOS-Access")
        if "hc_portal_evaluate_form" not in portal_txt:
            errors.append("firmware/main/wifi_portal.c must validate submissions with hc_portal_evaluate_form")

    main_cmake = REPO / "firmware/main/CMakeLists.txt"
    if main_cmake.exists():
        main_cmake_txt = main_cmake.read_text(encoding="utf-8")
        if "portal_form_logic.c" not in main_cmake_txt:
            errors.append("firmware/main/CMakeLists.txt must compile portal_form_logic.c")

    for part_csv in sorted(MAIN_PARTITIONS.glob("*.csv")):
        mirror = ACCESS_PARTITIONS / part_csv.name
        if not mirror.exists():
            errors.append(f"missing firmware/access/partitions/{part_csv.name}")
        elif mirror.read_bytes() != part_csv.read_bytes():
            errors.append(f"partition table drift in firmware/access/partitions/{part_csv.name}")

    compat = resolve_compatible_access_boards()
    slugs = {b["board_slug"] for b in compat}
    if "nodemcu-esp8266" in slugs:
        errors.append("nodemcu-esp8266 must never appear in HomecoreOS-Access targets")
    if "esp32-h2-devkitm-1" in slugs:
        errors.append("esp32-h2-devkitm-1 must never appear in HomecoreOS-Access targets")
    if len(compat) < 20:
        errors.append(f"expected at least 20 compatible Wi-Fi ESP32 targets, got {len(compat)}")

    for entry in compat:
        overlay = BOARDS_DIR / f"{entry['board_slug']}.sdkconfig"
        if not overlay.exists():
            errors.append(f"compatible board {entry['board_slug']} has no sdkconfig overlay")

    return errors


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(65536):
            h.update(chunk)
    return h.hexdigest()


def write_manifest(
    out_path: pathlib.Path,
    board_slug: str,
    version: str,
    channel: str,
    usb_bin: pathlib.Path,
    ota_bin: pathlib.Path,
) -> dict:
    compat = {b["board_slug"]: b for b in resolve_compatible_access_boards()}
    if board_slug not in compat:
        raise ValueError(f"Board '{board_slug}' is incompatible with HomecoreOS-Access")

    entry = compat[board_slug]
    manifest = {
        "name": "HomecoreOS-Access",
        "firmware_family": "homecoreos-access",
        "project_template_slug": "attendly",
        "version": version,
        "channel": channel,
        "board_slug": board_slug,
        "chip_family": entry["chip_family"],
        "partition_scheme": entry["partition_scheme"],
        "usb_factory": {
            "filename": usb_bin.name,
            "size_bytes": usb_bin.stat().st_size,
            "sha256": sha256_file(usb_bin),
            "flash_offset": "0x0",
        },
        "ota_app": {
            "filename": ota_bin.name,
            "size_bytes": ota_bin.stat().st_size,
            "sha256": sha256_file(ota_bin),
        },
    }
    out_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def emit_github_matrix() -> int:
    compat = resolve_compatible_access_boards()
    event_name = os.environ.get("EVENT_NAME", "").strip()
    board_input = os.environ.get("INPUT_BOARD_SLUG", "").strip()
    version = (os.environ.get("INPUT_VERSION", "").strip() or "1.0.0").lstrip("v")
    channel = os.environ.get("INPUT_CHANNEL", "").strip() or "stable"

    if event_name == "workflow_dispatch" and board_input and board_input != "all":
        selected = [b for b in compat if b["board_slug"] == board_input]
        if not selected:
            print(
                f"ERROR: Board '{board_input}' is unknown or incompatible with HomecoreOS-Access.",
                file=sys.stderr,
            )
            return 1
    else:
        selected = compat

    payload = json.dumps({"include": selected}, separators=(",", ":"))
    gh_out = os.environ.get("GITHUB_OUTPUT")
    if gh_out:
        with open(gh_out, "a", encoding="utf-8") as fh:
            fh.write(f"matrix={payload}\n")
            fh.write(f"version={version}\n")
            fh.write(f"channel={channel}\n")
    print(f"Resolved {len(selected)} HomecoreOS-Access target(s) for v{version} ({channel})")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--emit-github-matrix", action="store_true")
    parser.add_argument("--write-manifest", type=pathlib.Path)
    parser.add_argument("--board", type=str)
    parser.add_argument("--version", type=str, default="1.0.0")
    parser.add_argument("--channel", type=str, default="stable")
    parser.add_argument("--usb-bin", type=pathlib.Path)
    parser.add_argument("--ota-bin", type=pathlib.Path)
    args = parser.parse_args()

    errors = verify_access_tree()
    if errors:
        print("HomecoreOS-Access verification FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    if args.emit_github_matrix:
        return emit_github_matrix()

    if args.write_manifest:
        if not (args.board and args.usb_bin and args.ota_bin):
            print("--write-manifest requires --board, --usb-bin, and --ota-bin", file=sys.stderr)
            return 1
        write_manifest(
            args.write_manifest,
            args.board,
            args.version,
            args.channel,
            args.usb_bin,
            args.ota_bin,
        )
        print(f"Wrote HomecoreOS-Access manifest: {args.write_manifest}")
        return 0

    compat = resolve_compatible_access_boards()
    print(
        f"HomecoreOS-Access verification OK: {len(compat)} compatible ESP32 targets, "
        "ESP8266 & ESP32-H2 excluded, partitions synced"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
