import json
import pathlib
import shutil
import tempfile
import unittest

from verify_access_firmware import (
    EXCLUDED_CHIPS,
    GENERATED_DIR_COMPONENTS,
    MAINTAINED_EXTENSIONS,
    GENERATED_EXACT_NAMES,
    GENERATED_NAME_PREFIXES,
    is_maintained_source_file,
    resolve_compatible_access_boards,
    verify_access_tree,
    write_manifest,
)

REPO = pathlib.Path(__file__).resolve().parents[2]
ACCESS_DIR = REPO / "firmware" / "access"


class IsMaintainedSourceFileTests(unittest.TestCase):
    """False-positive protection: generated/build outputs must not be scanned."""

    def test_maintained_source_files_are_scanned(self) -> None:
        self.assertTrue(is_maintained_source_file(ACCESS_DIR / "main" / "access_main.c"))
        self.assertTrue(is_maintained_source_file(ACCESS_DIR / "main" / "access_mqtt.h"))
        self.assertTrue(is_maintained_source_file(ACCESS_DIR / "main" / "Kconfig.projbuild"))
        self.assertTrue(is_maintained_source_file(ACCESS_DIR / "main" / "CMakeLists.txt"))
        self.assertTrue(is_maintained_source_file(ACCESS_DIR / "sdkconfig.defaults"))

    def test_board_sdkconfig_overlays_are_scanned(self) -> None:
        overlay = REPO / "firmware" / "boards" / "esp32-devkitc-v4.sdkconfig"
        self.assertTrue(is_maintained_source_file(overlay))

    def test_partition_csvs_are_scanned(self) -> None:
        self.assertTrue(
            is_maintained_source_file(ACCESS_DIR / "partitions" / "partitions_16mb.csv")
        )

    def test_generated_build_directory_is_excluded(self) -> None:
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/build.ninja")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/config/sdkconfig.h")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/ota_map.bin")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/app.map")))

    def test_generated_name_patterns_are_excluded(self) -> None:
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/sdkconfig.h")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/sdkconfig")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/sdkconfig.old")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/sdkconfig.version")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/config/kconfig_menus.json")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/config/compile_commands.json")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/gen_esp_idf.h")))

    def test_binaries_and_linker_maps_are_excluded(self) -> None:
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/homecoreos-access.bin")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/homecoreos-access.elf")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/app.map")))

    def test_non_source_extensions_are_excluded(self) -> None:
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/readme.txt")))
        self.assertFalse(is_maintained_source_file(pathlib.Path("firmware/access/build/something.log")))


class VerifyAccessTreeTests(unittest.TestCase):
    """Integration tests for verify_access_tree() against the real source tree."""

    def test_access_tree_passes_verification(self) -> None:
        self.assertEqual(verify_access_tree(), [])

    def test_verifier_tolerates_generated_files_with_espnow(self) -> None:
        """Generated build files containing espnow must NOT fail verification."""
        build_dir = ACCESS_DIR / "build"
        build_dir.mkdir(exist_ok=True)
        (build_dir / "build.ninja").write_text("CONFIG_ESP_NOW_ENABLED=y\nespnow_link.o\n")
        (build_dir / "config").mkdir(exist_ok=True)
        (build_dir / "config" / "sdkconfig.h").write_text("#define CONFIG_ESP_NOW 1\n")
        (build_dir / "app.map").write_text(".text.esp_now_send 0x40000000\n")
        try:
            errors = verify_access_tree()
            self.assertEqual(errors, [], f"Unexpected errors: {errors}")
        finally:
            shutil.rmtree(build_dir, ignore_errors=True)

    def test_verifier_detects_source_file_including_esp_now_h(self) -> None:
        """An Attendly source file that #includes esp_now.h must fail verification."""
        bad = ACCESS_DIR / "main" / "_test_espnow_violation.c"
        bad.write_text('#include "esp_now.h"\nvoid foo(void) {}\n')
        try:
            errors = verify_access_tree()
            self.assertNotEqual(errors, [])
            self.assertTrue(
                any("_test_espnow_violation.c" in e for e in errors),
                f"Expected violation for _test_espnow_violation.c, got: {errors}",
            )
        finally:
            bad.unlink(missing_ok=True)

    def test_verifier_detects_esp_now_api_usage(self) -> None:
        """An Attendly source file calling ESP-NOW APIs must fail verification."""
        bad = ACCESS_DIR / "main" / "_test_espnow_api.c"
        bad.write_text('void foo(void) { esp_now_send(NULL, NULL, 0); }\n')
        try:
            errors = verify_access_tree()
            self.assertNotEqual(errors, [])
            self.assertTrue(
                any("_test_espnow_api.c" in e for e in errors),
                f"Expected violation for _test_espnow_api.c, got: {errors}",
            )
        finally:
            bad.unlink(missing_ok=True)

    def test_verifier_detects_espnow_link_c_in_cmake(self) -> None:
        """Registering espnow_link.c in Access CMakeLists.txt must fail."""
        cmake = ACCESS_DIR / "main" / "CMakeLists.txt"
        original = cmake.read_text(encoding="utf-8")
        try:
            cmake.write_text(original + '\n        "${HC_SHARED_MAIN}/espnow_link.c"\n')
            errors = verify_access_tree()
            self.assertNotEqual(errors, [])
            self.assertTrue(
                any("espnow_link.c" in e for e in errors),
                f"Expected espnow_link.c error, got: {errors}",
            )
        finally:
            cmake.write_text(original)

    def test_verifier_detects_role_runtime_c_in_cmake(self) -> None:
        """Registering role_runtime.c in Access CMakeLists.txt must fail."""
        cmake = ACCESS_DIR / "main" / "CMakeLists.txt"
        original = cmake.read_text(encoding="utf-8")
        try:
            cmake.write_text(original + '\n        "${HC_SHARED_MAIN}/role_runtime.c"\n')
            errors = verify_access_tree()
            self.assertNotEqual(errors, [])
            self.assertTrue(
                any("role_runtime.c" in e for e in errors),
                f"Expected role_runtime.c error, got: {errors}",
            )
        finally:
            cmake.write_text(original)

    def test_verifier_detects_forbidden_kconfig_symbols(self) -> None:
        """HOMECORE_ROLE_DEFAULT or HOMECORE_ESPNOW_CHANNEL in Kconfig must fail."""
        kconfig = ACCESS_DIR / "main" / "Kconfig.projbuild"
        original = kconfig.read_text(encoding="utf-8")
        try:
            kconfig.write_text(original + '\nconfig HOMECORE_ROLE_DEFAULT\n    default "controller"\n')
            errors = verify_access_tree()
            self.assertNotEqual(errors, [])
            self.assertTrue(
                any("HOMECORE_ROLE_DEFAULT" in e for e in errors),
                f"Expected HOMECORE_ROLE_DEFAULT error, got: {errors}",
            )
        finally:
            kconfig.write_text(original)

    def test_verifier_detects_controller_role_in_bridge(self) -> None:
        """Reporting role=controller in access_config_bridge.c must fail."""
        bridge = ACCESS_DIR / "main" / "access_config_bridge.c"
        original = bridge.read_text(encoding="utf-8")
        try:
            bridge.write_text(original.replace('"role", "access"', '"role", "controller"'))
            errors = verify_access_tree()
            self.assertNotEqual(errors, [])
            # Either the missing "access" role or the forbidden "controller"
            # role should be flagged.
            self.assertTrue(
                any("role" in e.lower() for e in errors),
                f"Expected role-related error, got: {errors}",
            )
        finally:
            bridge.write_text(original)

    def test_verifier_detects_mqtt_scan_event_copy(self) -> None:
        """Publishing scan events over MQTT in access_main.c must fail."""
        main_c = ACCESS_DIR / "main" / "access_main.c"
        original = main_c.read_text(encoding="utf-8")
        try:
            main_c.write_text(
                original
                + '\nint hc_access_mqtt_publish_project_event(const char *p) { return 0; }\n'
            )
            errors = verify_access_tree()
            self.assertNotEqual(errors, [])
            self.assertTrue(
                any("MQTT" in e and "scan" in e.lower() for e in errors),
                f"Expected MQTT scan-event error, got: {errors}",
            )
        finally:
            main_c.write_text(original)


class BoardCompatibilityTests(unittest.TestCase):
    """Board compatibility, exclusions, and sdkconfig overlay checks."""

    def test_excludes_esp8266_and_esp32h2_while_including_20_wifi_esp32_boards(self) -> None:
        boards = resolve_compatible_access_boards()
        slugs = {b["board_slug"] for b in boards}
        self.assertEqual(len(boards), 20)
        self.assertNotIn("nodemcu-esp8266", slugs)
        self.assertNotIn("esp32-h2-devkitm-1", slugs)
        self.assertIn("esp32-s3-devkitc-1-n16r8", slugs)
        self.assertIn("esp32-devkitc-v4", slugs)
        self.assertIn("seeed-xiao-esp32c6", slugs)

    def test_excluded_chips_constant(self) -> None:
        self.assertIn("esp8266", EXCLUDED_CHIPS)
        self.assertIn("esp32h2", EXCLUDED_CHIPS)
        self.assertIn("esp32h21", EXCLUDED_CHIPS)
        self.assertIn("esp32h4", EXCLUDED_CHIPS)
        self.assertIn("esp32p4", EXCLUDED_CHIPS)

    def test_every_compatible_board_has_sdkconfig_overlay(self) -> None:
        boards = resolve_compatible_access_boards()
        for entry in boards:
            overlay = REPO / "firmware" / "boards" / f"{entry['board_slug']}.sdkconfig"
            self.assertTrue(
                overlay.exists(),
                f"Missing sdkconfig overlay for {entry['board_slug']}",
            )


class AccessCMakeSourceRegistrationTests(unittest.TestCase):
    """Access CMakeLists.txt source registration checks."""

    def test_access_cmake_compiles_required_shared_sources(self) -> None:
        cmake = (ACCESS_DIR / "main" / "CMakeLists.txt").read_text(encoding="utf-8")
        for shared in ("provisioning_logic.c", "ble_provisioning.c", "wifi_portal.c",
                       "pairing_client.c", "portal_form_logic.c"):
            self.assertIn(
                shared, cmake,
                f"CMakeLists.txt must compile shared source {shared}",
            )

    def test_access_cmake_compiles_own_sources(self) -> None:
        cmake = (ACCESS_DIR / "main" / "CMakeLists.txt").read_text(encoding="utf-8")
        for own in ("access_progress.c", "url_normalize.c"):
            self.assertIn(own, cmake, f"CMakeLists.txt must compile {own}")

    def test_access_cmake_does_not_compile_espnow_link_or_role_runtime(self) -> None:
        cmake = (ACCESS_DIR / "main" / "CMakeLists.txt").read_text(encoding="utf-8")
        self.assertNotIn("espnow_link.c", cmake)
        self.assertNotIn("role_runtime.c", cmake)


class PartitionConsistencyTests(unittest.TestCase):
    """Partition table mirroring between firmware/partitions and firmware/access/partitions."""

    def test_access_partitions_mirror_main_partitions(self) -> None:
        main_parts = REPO / "firmware" / "partitions"
        access_parts = ACCESS_DIR / "partitions"
        for csv in sorted(main_parts.glob("*.csv")):
            mirror = access_parts / csv.name
            self.assertTrue(mirror.exists(), f"Missing mirror: {csv.name}")
            self.assertEqual(
                mirror.read_bytes(), csv.read_bytes(),
                f"Partition drift: {csv.name}",
            )


class ManifestGenerationTests(unittest.TestCase):
    """USB factory, OTA binary, and manifest generation checks."""

    def test_write_manifest_for_compatible_board(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = pathlib.Path(tmpdir)
            usb = tmp / "HomecoreOS-Access-esp32-devkitc-v4-v1.0.0.bin"
            ota = tmp / "HomecoreOS-Access-esp32-devkitc-v4-v1.0.0-ota.bin"
            out = tmp / "manifest.json"
            usb.write_bytes(b"A" * 1024)
            ota.write_bytes(b"B" * 512)

            manifest = write_manifest(out, "esp32-devkitc-v4", "1.0.0", "stable", usb, ota)
            self.assertEqual(manifest["firmware_family"], "homecoreos-access")
            self.assertEqual(manifest["project_template_slug"], "attendly")
            self.assertEqual(manifest["board_slug"], "esp32-devkitc-v4")
            self.assertEqual(manifest["version"], "1.0.0")
            self.assertEqual(manifest["channel"], "stable")
            self.assertEqual(manifest["usb_factory"]["filename"], usb.name)
            self.assertEqual(manifest["usb_factory"]["size_bytes"], 1024)
            self.assertEqual(len(manifest["usb_factory"]["sha256"]), 64)
            self.assertEqual(manifest["ota_app"]["filename"], ota.name)
            self.assertEqual(manifest["ota_app"]["size_bytes"], 512)
            self.assertEqual(len(manifest["ota_app"]["sha256"]), 64)

            parsed = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(parsed["usb_factory"]["sha256"], manifest["usb_factory"]["sha256"])

    def test_write_manifest_rejects_incompatible_board(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = pathlib.Path(tmpdir)
            usb = tmp / "usb.bin"
            ota = tmp / "ota.bin"
            out = tmp / "manifest.json"
            usb.write_bytes(b"A")
            ota.write_bytes(b"B")

            with self.assertRaises(ValueError):
                write_manifest(out, "esp32-h2-devkitm-1", "1.0.0", "stable", usb, ota)

            with self.assertRaises(ValueError):
                write_manifest(out, "nodemcu-esp8266", "1.0.0", "stable", usb, ota)


if __name__ == "__main__":
    unittest.main()
