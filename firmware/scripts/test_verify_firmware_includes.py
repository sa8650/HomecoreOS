#!/usr/bin/env python3
"""Unit tests for `verify_firmware_includes.py`.

The verifier exists because a missing `#include` in firmware C source is only
caught by a full ESP-IDF build. The regression that prompted it:

    firmware/access/main/access_main.c:611: error: implicit declaration of
    function 'hc_runtime_health_bind_task'

...which stopped the GitHub firmware build, while every host C test and every
TypeScript suite stayed green. `pairing_client.c` had the same defect with
`hc_collect_runtime_health` / `hc_runtime_health_t`.
"""

from __future__ import annotations

import os
import sys
import tempfile
import unittest

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(SCRIPT_DIR))

sys.path.insert(0, SCRIPT_DIR)
import verify_firmware_includes as vfi  # noqa: E402


def write_tree(root: str, files: dict[str, str]) -> None:
    for rel_path, body in files.items():
        path = os.path.join(root, rel_path)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(body)


class FirmwareIncludeTests(unittest.TestCase):
    def test_the_repository_resolves_every_project_call(self) -> None:
        problems, missing, sources, headers = vfi.verify(REPO_ROOT)
        self.assertEqual(problems, [])
        self.assertEqual(missing, [])
        # Sanity check that the verifier actually walked the firmware tree.
        self.assertGreaterEqual(sources, 30)
        self.assertGreaterEqual(headers, 20)

    def test_the_three_sources_that_use_runtime_health_include_its_header(self) -> None:
        """The exact regression: call/type used, header missing from the source."""
        for rel_path in (
            "firmware/main/main.c",
            "firmware/access/main/access_main.c",
            "firmware/main/pairing_client.c",
        ):
            with open(os.path.join(REPO_ROOT, rel_path), encoding="utf-8") as handle:
                body = handle.read()
            self.assertIn('#include "runtime_health.h"', body, rel_path)

    def test_flags_a_call_whose_header_is_not_included(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            write_tree(
                tmp,
                {
                    "firmware/main/health.h": "void hc_health_bind(void);\n",
                    "firmware/main/plain.c": (
                        '#include "health.h"\nvoid f(void) { hc_health_bind(); }\n'
                    ),
                    "firmware/main/broken.c": "void g(void) { hc_health_bind(); }\n",
                },
            )
            problems, _, _, _ = vfi.verify(tmp)
            self.assertEqual(len(problems), 1)
            self.assertEqual(problems[0][0], "firmware/main/broken.c")
            self.assertIn("hc_health_bind()", problems[0][2])
            self.assertIn("include the header", problems[0][2])

    def test_static_inline_header_definition_counts_as_a_declaration(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            write_tree(
                tmp,
                {
                    "firmware/main/helpers.h": (
                        "static inline int hc_helper(int value) { return value + 1; }\n"
                    ),
                    "firmware/main/user.c": (
                        '#include "helpers.h"\nint f(void) { return hc_helper(1); }\n'
                    ),
                },
            )
            problems, _, _, _ = vfi.verify(tmp)
            self.assertEqual(problems, [])

    def test_transitive_includes_count_and_access_sees_shared_headers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            write_tree(
                tmp,
                {
                    "firmware/main/inner.h": "void hc_inner(void);\n",
                    "firmware/main/outer.h": '#include "inner.h"\n',
                    "firmware/access/main/access.c": (
                        '#include "outer.h"\nvoid app_main(void) { hc_inner(); }\n'
                    ),
                },
            )
            problems, _, _, _ = vfi.verify(tmp)
            self.assertEqual(problems, [])

    def test_a_macro_is_not_a_declaration(self) -> None:
        """Function-like macros must not be mistaken for prototypes."""
        with tempfile.TemporaryDirectory() as tmp:
            write_tree(
                tmp,
                {
                    "firmware/main/count.h": (
                        "#define HC_COUNT (sizeof(HC_ROWS) / sizeof(HC_ROWS[0]))\n"
                        "static const int HC_ROWS[] = { 1, 2 };\n"
                    ),
                    "firmware/main/real.h": "void hc_real(void);\n",
                    "firmware/main/user.c": (
                        '#include "count.h"\nvoid f(void) { hc_real(); }\n'
                    ),
                },
            )
            problems, _, _, _ = vfi.verify(tmp)
            self.assertEqual(len(problems), 1)
            self.assertIn("hc_real()", problems[0][2])

    def test_external_headers_and_libc_calls_are_ignored(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            write_tree(
                tmp,
                {
                    "firmware/main/missing.h": "void hc_missing(void);\n",
                    "firmware/main/user.c": (
                        '#include "esp_wifi.h"\n#include <string.h>\n'
                        "void f(char *a, char *b) { memcpy(a, b, 4); hc_missing(); }\n"
                    ),
                },
            )
            problems, _, _, _ = vfi.verify(tmp)
            # Only the project function is the verifier's business.
            self.assertEqual(len(problems), 1)
            self.assertIn("hc_missing()", problems[0][2])

    def test_extern_c_block_is_transparent(self) -> None:
        """Headers wrap their interface in `extern \"C\" { }`: still top level."""
        with tempfile.TemporaryDirectory() as tmp:
            write_tree(
                tmp,
                {
                    "firmware/main/health.h": (
                        "#pragma once\n"
                        "#ifdef __cplusplus\nextern \"C\" {\n#endif\n"
                        "void hc_health_bind(void);\n"
                        "#ifdef __cplusplus\n}\n#endif\n"
                    ),
                    "firmware/main/user.c": (
                        '#include "health.h"\nvoid f(void) { hc_health_bind(); }\n'
                    ),
                },
            )
            problems, _, _, _ = vfi.verify(tmp)
            self.assertEqual(problems, [])


    def test_flags_a_project_type_used_without_its_header(self) -> None:
        """`hc_runtime_health_t` in pairing_client.c: unknown type name."""
        with tempfile.TemporaryDirectory() as tmp:
            write_tree(
                tmp,
                {
                    "firmware/main/health.h": (
                        "typedef struct { int heap; } hc_health_t;\n"
                        "void hc_health_collect(hc_health_t *out);\n"
                    ),
                    "firmware/main/user.c": (
                        '#include "health.h"\n'
                        "static hc_health_t s_health;\n"
                        "void f(void) { hc_health_collect(&s_health); }\n"
                    ),
                    "firmware/main/other.c": (
                        "static hc_health_t s_other;\nvoid g(void) { (void)s_other; }\n"
                    ),
                },
            )
            problems, _, _, _ = vfi.verify(tmp)
            self.assertEqual(len(problems), 1)
            self.assertEqual(problems[0][0], "firmware/main/other.c")
            self.assertIn("hc_health_t", problems[0][2])

    def test_reports_a_declared_function_that_is_never_defined(self) -> None:
        """A prototype with no definition is an undefined reference at link."""
        with tempfile.TemporaryDirectory() as tmp:
            write_tree(
                tmp,
                {
                    "firmware/main/api.h": "void hc_api(void);\nvoid hc_present(void);\n",
                    "firmware/main/api.c": "void hc_present(void) {}\n",
                },
            )
            _, missing, _, _ = vfi.verify(tmp)
            self.assertEqual(missing, [("firmware/main/api.h", "hc_api")])

    def test_a_static_inline_definition_in_a_header_counts_as_defined(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            write_tree(
                tmp,
                {
                    "firmware/main/api.h": (
                        "static inline int hc_inline(void) { return 1; }\n"
                        "void hc_defined(void);\n"
                    ),
                    "firmware/main/api.c": "void hc_defined(void) {}\n",
                },
            )
            _, missing, _, _ = vfi.verify(tmp)
            self.assertEqual(missing, [])


if __name__ == "__main__":
    unittest.main()
