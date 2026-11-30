#!/usr/bin/env python3
"""Tests for `verify_access_locking.py`.

A verifier that cannot fail is worse than none: it converts "we never checked"
into a green tick. These tests feed it the exact defect shapes that have already
shipped once, and assert that each is reported, plus the correct shapes that must
stay silent so the rule does not become noise people work around.
"""

from __future__ import annotations

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

import verify_access_locking as verifier


def check(
    body: str,
    filename: str = "access_main.c",
    tree_array_members: set[str] | None = None,
) -> list[verifier.Finding]:
    """Run both per-file checks over a snippet without touching the real tree."""
    with TemporaryDirectory() as tmp:
        path = Path(tmp) / filename
        path.write_text(body, encoding="utf-8")
        return verifier.check_source(path) + verifier.check_compilability(
            path, tree_array_members
        )


class ReentrantLockTests(unittest.TestCase):
    def test_reports_public_api_called_while_locked(self) -> None:
        # This is the exact shape that shipped: restore inside a locked section.
        findings = check(
            """
            static void refresh(void) {
                hc_access_lock();
                hc_access_restore_bootstrap_state(json);
                hc_access_unlock();
            }
            """
        )
        messages = " ".join(f.message for f in findings)
        self.assertIn("hc_access_restore_bootstrap_state", messages)
        self.assertIn("non-recursive", messages)

    def test_reports_apply_called_while_locked(self) -> None:
        findings = check(
            """
            bool wrapper(const char *j) {
                hc_access_lock();
                bool ok = hc_access_apply_bootstrap_json(j, 0);
                hc_access_unlock();
                return ok;
            }
            """
        )
        self.assertTrue(any("hc_access_apply_bootstrap_json" in f.message for f in findings))

    def test_accepts_the_locked_variant(self) -> None:
        findings = check(
            """
            static void refresh(void) {
                hc_access_lock();
                hc_access_restore_bootstrap_state_locked(json);
                hc_access_unlock();
            }
            """
        )
        self.assertEqual(findings, [])

    def test_accepts_public_call_after_unlock(self) -> None:
        # The fix: release first, then call the public function.
        findings = check(
            """
            static void refresh(void) {
                hc_access_lock();
                rt->x = 1;
                hc_access_unlock();
                hc_access_restore_bootstrap_state(json);
            }
            """
        )
        self.assertEqual(findings, [])

    def test_accepts_public_call_before_lock(self) -> None:
        findings = check(
            """
            static void refresh(void) {
                hc_access_restore_bootstrap_state(json);
                hc_access_lock();
                rt->x = 1;
                hc_access_unlock();
            }
            """
        )
        self.assertEqual(findings, [])


class BalanceTests(unittest.TestCase):
    def test_reports_leaked_lock(self) -> None:
        findings = check(
            """
            static void leak(void) {
                hc_access_lock();
                rt->x = 1;
            }
            """
        )
        self.assertTrue(any("takes the access lock 1 time(s)" in f.message for f in findings))

    def test_reports_return_while_holding(self) -> None:
        findings = check(
            """
            static bool early(void) {
                hc_access_lock();
                if (bad()) return false;
                hc_access_unlock();
                return true;
            }
            """
        )
        self.assertTrue(any("returns while still holding" in f.message for f in findings))

    def test_accepts_balanced_lock(self) -> None:
        findings = check(
            """
            static void fine(void) {
                hc_access_lock();
                rt->x = 1;
                hc_access_unlock();
            }
            """
        )
        self.assertEqual(findings, [])


class CommentAndStringTests(unittest.TestCase):
    def test_lock_mentioned_in_a_comment_is_not_code(self) -> None:
        # A log line or comment that names the function must not be a finding.
        findings = check(
            """
            static void refresh(void) {
                /* hc_access_restore_bootstrap_state(json); */
                ESP_LOGI(TAG, "calling hc_access_apply_bootstrap_json");
                hc_access_lock();
                rt->x = 1;
                hc_access_unlock();
            }
            """
        )
        self.assertEqual(findings, [])


class MutexCreationTests(unittest.TestCase):
    def test_reports_recursive_mutex(self) -> None:
        findings = check(
            """
            void hc_access_bridge_init(void) {
                s_m = xSemaphoreCreateRecursiveMutex();
            }
            """,
            filename="access_config_bridge.c",
        )
        self.assertTrue(any("RecursiveMutex" in f.message for f in findings))

    def test_reports_missing_plain_mutex(self) -> None:
        findings = check(
            """
            void hc_access_bridge_init(void) {
                s_m = NULL;
            }
            """,
            filename="access_config_bridge.c",
        )
        self.assertTrue(any("xSemaphoreCreateMutex" in f.message for f in findings))


class HeaderContractTests(unittest.TestCase):
    def test_locked_variant_must_document_the_contract(self) -> None:
        with TemporaryDirectory() as tmp:
            header = Path(tmp) / "access_config_bridge.h"
            header.write_text(
                "bool hc_access_restore_bootstrap_state_locked(const char *json);\n",
                encoding="utf-8",
            )
            with mock.patch.object(verifier, "ACCESS_MAIN", Path(tmp)):
                findings = verifier.check_headers()
            self.assertTrue(any("not documented" in f.message for f in findings))

    def test_documented_locked_variant_passes(self) -> None:
        with TemporaryDirectory() as tmp:
            header = Path(tmp) / "access_config_bridge.h"
            header.write_text(
                "/**\n"
                " * Same, for a caller that already holds the lock.\n"
                " */\n"
                "bool hc_access_restore_bootstrap_state_locked(const char *json);\n",
                encoding="utf-8",
            )
            with mock.patch.object(verifier, "ACCESS_MAIN", Path(tmp)):
                findings = verifier.check_headers()
            self.assertEqual(findings, [])


class CompilabilityTests(unittest.TestCase):
    """The two error classes only ESP-IDF reports, now caught statically."""

    def test_reports_use_before_definition(self) -> None:
        # This shipped once: monotonic_ms() was defined 20 lines below its use.
        findings = check(
            """
            static int64_t wall_clock(void) {
                return monotonic_ms() / 1000;
            }
            static uint32_t monotonic_ms(void) {
                return 42;
            }
            """
        )
        self.assertTrue(any("before it is defined" in f.message for f in findings))

    def test_accepts_a_forward_declaration(self) -> None:
        findings = check(
            """
            static uint32_t monotonic_ms(void);
            static int64_t wall_clock(void) {
                return monotonic_ms() / 1000;
            }
            static uint32_t monotonic_ms(void) {
                return 42;
            }
            """
        )
        self.assertEqual(findings, [])

    def test_reports_array_tested_against_null(self) -> None:
        # `dec->line1 ? dec->line1 : "..."` -> -Werror=address on every board.
        findings = check(
            """
            static void show(const hc_access_scan_decision_t *dec) {
                render(dec->line1 ? dec->line1 : "Queue Full", "Sync Needed");
            }
            """,
            tree_array_members={"line1"},
        )
        self.assertTrue(any("always true" in f.message for f in findings))

    def test_accepts_first_byte_test(self) -> None:
        findings = check(
            """
            static void show(const hc_access_scan_decision_t *dec) {
                render(dec->line1[0] != '\\0' ? dec->line1 : "Queue Full", "Sync");
            }
            """,
            tree_array_members={"line1"},
        )
        self.assertEqual(findings, [])

    def test_accepts_null_check_on_a_pointer_parameter(self) -> None:
        # access_display.c does this legitimately: `const char *line1` can be NULL.
        findings = check(
            """
            void hc_access_display_render(const char *line1, const char *line2) {
                const char *a = line1 ? line1 : "";
                (void)a;
            }
            """
        )
        self.assertEqual(findings, [])


class FormatTruncationTests(unittest.TestCase):
    """The third compile-error class: `-Werror=format-truncation`.

    Both shapes below shipped and turned the whole 20-board matrix red.
    """

    def test_reports_a_batch_id_buffer_that_is_too_small(self) -> None:
        # 8+1+8+1+4+1+4+1+6+6 = 46 characters; a 37-byte buffer truncates.
        findings = verifier.check_format_truncation(
            self._write(
                """
                static void f(void) {
                    char batch_id[37];
                    snprintf(batch_id, sizeof(batch_id), "%08lx-%08lx-%04lx-%04lx-%06lx%06lx",
                             (unsigned long)esp_random(), (unsigned long)esp_random(),
                             (unsigned long)(esp_random() & 0xFFFF),
                             (unsigned long)(esp_random() & 0xFFFF),
                             (unsigned long)(esp_random() & 0xFFFFFF),
                             (unsigned long)(esp_random() & 0xFFFFFF));
                }
                """
            )
        )
        self.assertTrue(any("batch_id[37]" in f.message for f in findings))

    def test_accepts_the_corrected_batch_id(self) -> None:
        findings = verifier.check_format_truncation(
            self._write(
                """
                static void f(void) {
                    char batch_id[47];
                    snprintf(batch_id, sizeof(batch_id), "%08lx-%08lx-%04lx-%04lx-%06lx%06lx",
                             (unsigned long)esp_random(), (unsigned long)esp_random(),
                             (unsigned long)(esp_random() & 0xFFFF),
                             (unsigned long)(esp_random() & 0xFFFF),
                             (unsigned long)(esp_random() & 0xFFFFFF),
                             (unsigned long)(esp_random() & 0xFFFFFF));
                }
                """
            )
        )
        self.assertEqual(findings, [])

    def test_reports_a_masked_byte_that_does_not_fit(self) -> None:
        findings = verifier.check_format_truncation(
            self._write(
                """
                static void f(unsigned ver) {
                    char ver_hex[3];
                    snprintf(ver_hex, sizeof(ver_hex), "0x%02X", (unsigned)(ver & 0xFFu));
                }
                """
            )
        )
        self.assertTrue(any("ver_hex[3]" in f.message for f in findings))

    def test_accepts_a_clamped_local_narrowed_by_division(self) -> None:
        # This is the pattern the firmware now uses, and the only form the C
        # compiler itself accepts.
        findings = verifier.check_format_truncation(
            self._write(
                """
                static void f(unsigned now_min) {
                    char clock_buf[6];
                    const unsigned clamped_min = now_min % 1440u;
                    snprintf(clock_buf, sizeof(clock_buf), "%02u:%02u",
                             clamped_min / 60u, clamped_min % 60u);
                }
                """
            )
        )
        self.assertEqual(findings, [])

    def test_does_not_flag_an_unknown_size_pointer_parameter(self) -> None:
        # A helper formatting into `char *out` cannot be checked and GCC does not
        # check it either; flagging it would make the rule unusable.
        findings = verifier.check_format_truncation(
            self._write(
                """
                static void f(unsigned minutes, char *out, size_t out_size) {
                    snprintf(out, out_size, "%02u:%02u", minutes / 60u, minutes % 60u);
                }
                """
            )
        )
        self.assertEqual(findings, [])

    @staticmethod
    def _write(body: str) -> Path:
        tmp = TemporaryDirectory()
        # Keep the directory alive for the life of the process; the verifier reads
        # the file immediately.
        FormatTruncationTests._tmp = getattr(FormatTruncationTests, "_tmp", []) + [tmp]
        path = Path(tmp.name) / "access_main.c"
        path.write_text(body, encoding="utf-8")
        return path


class MainTests(unittest.TestCase):
    def test_refuses_to_pass_when_the_lock_is_never_taken(self) -> None:
        """A vacuous pass is the failure mode this guards against."""
        with TemporaryDirectory() as tmp:
            main_dir = Path(tmp)
            (main_dir / "access_config_bridge.c").write_text(
                "void hc_access_lock(void) { }\nvoid hc_access_unlock(void) { }\n",
                encoding="utf-8",
            )
            with mock.patch.object(verifier, "ACCESS_MAIN", main_dir):
                with mock.patch.object(verifier, "REPO_ROOT", Path(tmp)):
                    self.assertEqual(verifier.main([]), 1)


if __name__ == "__main__":
    unittest.main()
