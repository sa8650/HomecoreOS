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
