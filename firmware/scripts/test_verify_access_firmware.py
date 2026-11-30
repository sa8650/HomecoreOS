import json
import pathlib
import tempfile
import unittest

from verify_access_firmware import (
    resolve_compatible_access_boards,
    verify_access_tree,
    write_manifest,
)


class VerifyAccessFirmwareTests(unittest.TestCase):
    def test_access_tree_passes_verification(self) -> None:
        self.assertEqual(verify_access_tree(), [])

    def test_excludes_esp8266_and_esp32h2_while_including_20_wifi_esp32_boards(self) -> None:
        boards = resolve_compatible_access_boards()
        slugs = {b["board_slug"] for b in boards}
        self.assertEqual(len(boards), 20)
        self.assertNotIn("nodemcu-esp8266", slugs)
        self.assertNotIn("esp32-h2-devkitm-1", slugs)
        self.assertIn("esp32-s3-devkitc-1-n16r8", slugs)
        self.assertIn("esp32-devkitc-v4", slugs)
        self.assertIn("seeed-xiao-esp32c6", slugs)

    def test_access_tree_has_no_espnow_or_controller_role_references(self) -> None:
        # Attendly connects directly (Wi-Fi -> HTTPS pairing -> MQTT/TLS ->
        # heartbeat). The Access tree must carry no ESP-NOW reference, no
        # Controller/Node role configuration, and no MQTT scan-event copy.
        repo = pathlib.Path(__file__).resolve().parents[2]
        access_dir = repo / "firmware" / "access"
        for path in access_dir.rglob("*"):
            if not path.is_file():
                continue
            try:
                text = path.read_text(encoding="utf-8", errors="strict")
            except (UnicodeDecodeError, OSError):
                continue
            lowered = text.lower()
            self.assertNotIn("espnow", lowered, f"{path} references ESP-NOW")
            self.assertNotIn("esp_now", lowered, f"{path} references ESP-NOW")
            self.assertNotIn("esp-now", lowered, f"{path} references ESP-NOW")

        cmake_txt = (access_dir / "main" / "CMakeLists.txt").read_text(encoding="utf-8")
        self.assertNotIn("espnow_link.c", cmake_txt)
        self.assertNotIn("role_runtime.c", cmake_txt)

        kconfig_txt = (access_dir / "main" / "Kconfig.projbuild").read_text(encoding="utf-8")
        self.assertNotIn("HOMECORE_ROLE_DEFAULT", kconfig_txt)
        self.assertNotIn("HOMECORE_ESPNOW_CHANNEL", kconfig_txt)

        bridge_txt = (access_dir / "main" / "access_config_bridge.c").read_text(encoding="utf-8")
        self.assertIn('"role", "access"', bridge_txt)
        self.assertNotIn('"role", "controller"', bridge_txt)
        self.assertNotIn('"role", "node"', bridge_txt)

        main_txt = (access_dir / "main" / "access_main.c").read_text(encoding="utf-8")
        self.assertNotIn("hc_access_mqtt_publish_project_event", main_txt)

    def test_manifest_generation_and_incompatible_board_rejection(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = pathlib.Path(tmpdir)
            usb = tmp / "HomecoreOS-Access-esp32-devkitc-v4-v1.0.0.bin"
            ota = tmp / "HomecoreOS-Access-esp32-devkitc-v4-v1.0.0-ota.bin"
            out = tmp / "manifest.json"
            usb.write_bytes(b"\xE9" + b"\x00" * 1023)
            ota.write_bytes(b"\xE9" + b"\xFF" * 511)

            manifest = write_manifest(out, "esp32-devkitc-v4", "1.0.0", "stable", usb, ota)
            self.assertEqual(manifest["firmware_family"], "homecoreos-access")
            self.assertEqual(manifest["project_template_slug"], "attendly")
            parsed = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(parsed["usb_factory"]["size_bytes"], 1024)

            with self.assertRaises(ValueError):
                write_manifest(out, "esp32-h2-devkitm-1", "1.0.0", "stable", usb, ota)

            with self.assertRaises(ValueError):
                write_manifest(out, "nodemcu-esp8266", "1.0.0", "stable", usb, ota)


if __name__ == "__main__":
    unittest.main()
