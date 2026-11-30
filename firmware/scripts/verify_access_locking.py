#!/usr/bin/env python3
"""Static lock-discipline verifier for the HomecoreOS-Access firmware.

Why this exists
---------------
`hc_access_lock()` guards the attendance runtime and is backed by a plain
FreeRTOS mutex, which is *not* recursive. Calling any public access API from
inside a locked section therefore self-deadlocks the reader: the RFID task stops
dispatching taps, the display freezes on whatever it last showed, and nothing is
logged. That defect was introduced once already (the loop's clock refresh called
`hc_access_restore_bootstrap_state()` while holding the lock, which re-entered
through `apply_bootstrap_json()`), and no compiler or unit test caught it.

A deadlock is not something to discover on a reader in a lobby, so this script
enforces the rule statically over every C file in `firmware/access/main`:

  1. No function may hold the lock across a call to a *public* function that
     takes the lock itself. The permitted forms are the `_locked` variants,
     which are documented as requiring the caller to hold it.
  2. Every `hc_access_lock()` in a function is matched by exactly one
     `hc_access_unlock()` on the same function, and the function contains no
     early `return` while locked without releasing first.
  3. The mutex is never replaced with a recursive one to paper over (1): the
     bridge must create it with `xSemaphoreCreateMutex()`.

It also checks the two compile errors that only ESP-IDF reports and that cost a
full 20-board matrix run to discover:

  4. No static function is called above its definition without a forward
     declaration (an implicit declaration, which `-Werror` rejects).
  5. No array is compared against NULL (`-Werror=address`); the check is always
     true, and that is always a bug in the intent rather than the syntax.

The checks are deliberately syntactic rather than a full parser. Every rule maps
to a mistake that has a plausible-looking shape, and the messages name the
offending function and line so the fix is obvious.

Exit status is 0 when every file obeys the rules, 1 otherwise.
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
ACCESS_MAIN = REPO_ROOT / "firmware" / "access" / "main"

LOCK = "hc_access_lock"
UNLOCK = "hc_access_unlock"

# Public entry points that acquire the lock themselves. Calling any of these
# while already locked is a self-deadlock.
LOCKING_PUBLIC_FUNCS = {
    "hc_access_apply_bootstrap_json",
    "hc_access_serialize_bootstrap_state",
    "hc_access_restore_bootstrap_state",
    "hc_access_bridge_init",
    "hc_access_get_snapshot",
    "hc_access_set_offline_cache",
    "hc_access_set_config_json",
    "hc_access_render_display",
}

# Suffix that marks a variant documented as "caller already holds the lock".
LOCKED_SUFFIX = "_locked"


@dataclass
class Finding:
    path: Path
    line: int
    message: str

    def render(self) -> str:
        rel = self.path.relative_to(REPO_ROOT)
        return f"{rel}:{self.line}: {self.message}"


def strip_comments_and_strings(source: str) -> str:
    """Blank out comments and string literals while preserving line numbers.

    A naive scan would otherwise report `/* call hc_access_lock() */` or a log
    message that mentions the lock as if it were code.
    """
    out: list[str] = []
    i = 0
    in_line_comment = False
    in_block_comment = False
    in_string = False
    while i < len(source):
        ch = source[i]
        nxt = source[i + 1] if i + 1 < len(source) else ""
        if in_line_comment:
            if ch == "\n":
                in_line_comment = False
                out.append(ch)
            else:
                out.append(" ")
            i += 1
            continue
        if in_block_comment:
            if ch == "*" and nxt == "/":
                in_block_comment = False
                out.append("  ")
                i += 2
                continue
            out.append("\n" if ch == "\n" else " ")
            i += 1
            continue
        if in_string:
            if ch == "\\":
                out.append("  ")
                i += 2
                continue
            if ch == '"':
                in_string = False
            out.append(" " if ch != "\n" else "\n")
            i += 1
            continue
        if ch == "/" and nxt == "/":
            in_line_comment = True
            out.append("  ")
            i += 2
            continue
        if ch == "/" and nxt == "*":
            in_block_comment = True
            out.append("  ")
            i += 2
            continue
        if ch == '"':
            in_string = True
            out.append(" ")
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def iter_functions(code: str) -> list[tuple[str, int, int]]:
    """Return `(name, start_line, end_line)` for every top-level function.

    Top-level is enough: the access bridge has no nested-function extensions in
    use, and brace depth 0 separates functions reliably.

    The leading `\s*` is deliberate. Project sources put definitions at column 0,
    but a definition indented inside `#if` blocks, or a snippet supplied by a
    test, must still be found; anchoring only at column 0 silently skipped those
    and made the rules pass vacuously.
    """
    functions: list[tuple[str, int, int]] = []
    name_re = re.compile(
        r"^\s*[A-Za-z_][\w\s\*]*?\b(?P<name>[A-Za-z_]\w*)\s*\([^;{]*\)\s*\{",
        re.MULTILINE,
    )
    for match in name_re.finditer(code):
        name = match.group("name")
        # Skip control-flow words that can look like this pattern.
        if name in {"if", "for", "while", "switch", "return", "sizeof", "else", "do"}:
            continue
        depth = 0
        start_line = code.count("\n", 0, match.start()) + 1
        index = match.end() - 1  # at the opening brace
        while index < len(code):
            if code[index] == "{":
                depth += 1
            elif code[index] == "}":
                depth -= 1
                if depth == 0:
                    end_line = code.count("\n", 0, index) + 1
                    functions.append((name, start_line, end_line))
                    break
            index += 1
    return functions


def check_source(path: Path) -> list[Finding]:
    findings: list[Finding] = []
    raw = path.read_text(encoding="utf-8")
    code = strip_comments_and_strings(raw)
    lines = code.splitlines()
    functions = iter_functions(code)

    # ---------------------------------------------------------------------
    # Rule 1: never call a lock-taking public API while holding the lock.
    # ---------------------------------------------------------------------
    for name, start, end in functions:
        body = "\n".join(lines[start - 1 : end])
        holds = False
        for offset, line in enumerate(body.splitlines(), start=start):
            if re.search(rf"\b{LOCK}\s*\(\s*\)", line):
                holds = True
            if re.search(rf"\b{UNLOCK}\s*\(\s*\)", line):
                holds = False
            if not holds:
                continue
            for func in LOCKING_PUBLIC_FUNCS:
                if func.endswith(LOCKED_SUFFIX):
                    continue
                if re.search(rf"\b{re.escape(func)}\s*\(", line):
                    findings.append(
                        Finding(
                            path,
                            offset,
                            f"{name}() calls {func}() while holding the access lock; "
                            f"{func}() takes the same non-recursive mutex. Call the "
                            f"{func}_locked() variant or release the lock first.",
                        )
                    )

    # ---------------------------------------------------------------------
    # Rule 2: balanced lock/unlock per function, no early return while locked.
    # ---------------------------------------------------------------------
    for name, start, end in functions:
        body = "\n".join(lines[start - 1 : end])
        locks = len(re.findall(rf"\b{LOCK}\s*\(\s*\)", body))
        unlocks = len(re.findall(rf"\b{UNLOCK}\s*\(\s*\)", body))
        if locks != unlocks:
            findings.append(
                Finding(
                    path,
                    start,
                    f"{name}() takes the access lock {locks} time(s) but releases it "
                    f"{unlocks} time(s); the mutex leaks and the next tap blocks "
                    f"forever.",
                )
            )
        # A `return` between a lock and its unlock strands the mutex.
        holds = False
        for offset, line in enumerate(body.splitlines(), start=start):
            if re.search(rf"\b{LOCK}\s*\(\s*\)", line):
                holds = True
            if re.search(rf"\b{UNLOCK}\s*\(\s*\)", line):
                holds = False
            if holds and re.search(r"\breturn\b", line):
                findings.append(
                    Finding(
                        path,
                        offset,
                        f"{name}() returns while still holding the access lock.",
                    )
                )

    # ---------------------------------------------------------------------
    # Rule 3: the mutex must stay non-recursive, and the bridge must create it.
    # ---------------------------------------------------------------------
    if path.name == "access_config_bridge.c":
        if "xSemaphoreCreateMutex()" not in raw:
            findings.append(
                Finding(
                    path,
                    1,
                    "the access mutex is no longer created with "
                    "xSemaphoreCreateMutex(); a recursive mutex would hide "
                    "lock re-entry instead of fixing it.",
                )
            )
        if "xSemaphoreCreateRecursiveMutex" in raw:
            findings.append(
                Finding(
                    path,
                    1,
                    "xSemaphoreCreateRecursiveMutex is used; fix the call site "
                    "with a _locked variant instead of weakening the lock.",
                )
            )
    return findings


def check_headers() -> list[Finding]:
    """Every `_locked` variant must say that it needs the lock held.

    The convention is only safe if it is documented: a `_locked` function whose
    header says nothing invites the next caller to use it unlocked.
    """
    findings: list[Finding] = []
    header = ACCESS_MAIN / "access_config_bridge.h"
    if not header.exists():
        return findings
    text = header.read_text(encoding="utf-8")
    for match in re.finditer(r"^\s*bool\s+(\w+_locked)\s*\(", text, re.MULTILINE):
        func = match.group(1)
        # Look back over the preceding comment block for the contract.
        prefix = text[: match.start()]
        comment_start = prefix.rfind("/**")
        if comment_start == -1 or not re.search(r"lock", prefix[comment_start:], re.I):
            line = text.count("\n", 0, match.start()) + 1
            findings.append(
                Finding(
                    header, line, f"{func}() is not documented as requiring the lock to be held"
                )
            )
    return findings


def collect_array_members() -> set[str]:
    """Every `char name[...]` declared anywhere in the access tree.

    Struct members are overwhelmingly declared in the headers, so a per-file scan
    misses exactly the case that broke the build (`dec->line1`, declared in
    `access_logic.h`, tested for NULL in `access_main.c`).

    Only declarations are collected, never parameters: `const char *line1` and
    `char line1[32]` can share a name in different scopes, and treating the
    pointer parameter as an array would flag correct NULL checks.
    """
    members: set[str] = set()
    declaration_re = re.compile(r"\bchar\s+(\w+)\s*\[[^\]]*\]\s*;")
    for path in sorted(ACCESS_MAIN.glob("*.h")) + sorted(ACCESS_MAIN.glob("*.c")):
        code = strip_comments_and_strings(path.read_text(encoding="utf-8"))
        for match in declaration_re.finditer(code):
            members.add(match.group(1))
    return members


def collect_pointer_names() -> set[str]:
    """Every name ever declared as `char *` anywhere in the access tree.

    A struct member declared `const char *ssid` is checked for NULL legitimately.
    Whether a name is a pointer cannot be decided from one file, so the whole tree
    contributes.
    """
    names: set[str] = set()
    for path in sorted(ACCESS_MAIN.glob("*.h")) + sorted(ACCESS_MAIN.glob("*.c")):
        code = strip_comments_and_strings(path.read_text(encoding="utf-8"))
        for match in re.finditer(r"\bchar\s*(?:const\s*)?\*\s*(\w+)", code):
            names.add(match.group(1))
    return names


def check_compilability(
    path: Path,
    tree_array_members: set[str] | None = None,
    tree_pointer_names: set[str] | None = None,
) -> list[Finding]:
    """Catch the error classes only the ESP-IDF compiler reports.

    Both shipped once and each cost a full 20-board matrix run to discover. They
    are cheap to detect statically, so they belong here rather than in the build.
    """
    findings: list[Finding] = []
    code = strip_comments_and_strings(path.read_text(encoding="utf-8"))
    lines = code.splitlines()

    # --- Rule 4: use-before-definition among static functions ---------------
    forward: set[str] = set()
    for line in lines:
        match = re.match(r"^\s*static\s+[\w\*\s]+?\b(\w+)\s*\([^;{]*\)\s*;", line)
        if match:
            forward.add(match.group(1))

    definitions: dict[str, int] = {}
    for index, line in enumerate(lines, start=1):
        match = re.match(r"^\s*static\s+[\w\*\s]+?\b(\w+)\s*\([^;]*\)\s*\{", line)
        if match:
            definitions.setdefault(match.group(1), index)

    for name, def_line in definitions.items():
        if name in forward:
            continue
        for index, line in enumerate(lines, start=1):
            if index >= def_line:
                break
            if re.match(r"^\s*static\b", line):
                continue
            if re.search(rf"\b{re.escape(name)}\s*\(", line):
                findings.append(
                    Finding(
                        path,
                        index,
                        f"{name}() is called before it is defined and has no forward "
                        f"declaration; ESP-IDF rejects this as an implicit declaration.",
                    )
                )
                break

    # --- Rule 5: an array compared to NULL ---------------------------------
    array_names: set[str] = set()
    for line in lines:
        for match in re.finditer(r"\bchar\s+(\w+)\s*\[[^\]]*\]\s*;", line):
            array_names.add(match.group(1))
    if tree_array_members:
        array_names |= tree_array_members

    # A name that is ever declared as a `char *` is a pointer somewhere, and a
    # pointer genuinely can be NULL. Struct members like `const char *ssid` live in
    # headers, so this must be a tree-wide question, not a per-file one: without it
    # `in->ssid ? in->ssid : ""` in portal_form_logic.c is a false positive.
    pointer_names: set[str] = set()
    if tree_pointer_names:
        pointer_names |= tree_pointer_names
    for line in lines:
        for match in re.finditer(r"\bchar\s*\*\s*(\w+)", line):
            pointer_names.add(match.group(1))

    for index, line in enumerate(lines, start=1):
        for match in re.finditer(r"\b(\w+)\s*\?\s*\1\s*:", line):
            name = match.group(1)
            if name in pointer_names:
                continue
            if name in array_names:
                findings.append(
                    Finding(
                        path,
                        index,
                        f"'{name}' is an array, so testing it against NULL is always true; "
                        f"ESP-IDF rejects this with -Werror=address. Test its first byte "
                        f"instead.",
                    )
                )
        for match in re.finditer(r"(\w+)->(\w+)\s*\?\s*\1->\2\s*:", line):
            field = match.group(2)
            if field in pointer_names:
                continue
            if field in array_names:
                findings.append(
                    Finding(
                        path,
                        index,
                        f"'{match.group(1)}->{field}' is an array, so testing it against "
                        f"NULL is always true; test its first byte instead.",
                    )
                )
    return findings


def collect_findings() -> list[Finding]:
    """Every finding in the access firmware tree."""
    sources = sorted(ACCESS_MAIN.glob("*.c")) + sorted(ACCESS_MAIN.glob("*.h"))
    findings: list[Finding] = []
    tree_array_members = collect_array_members()
    tree_pointer_names = collect_pointer_names()
    for path in sources:
        findings.extend(check_source(path))
        if path.suffix == ".c":
            findings.extend(check_compilability(path, tree_array_members, tree_pointer_names))
    findings.extend(check_headers())

    # The same two compile-only error classes occur in the shared firmware, which
    # the other workflow builds; checking it here costs nothing and covers it.
    shared_main = REPO_ROOT / "firmware" / "main"
    if shared_main.exists():
        shared_sources = sorted(shared_main.glob("*.h")) + sorted(shared_main.glob("*.c"))
        shared_arrays: set[str] = set()
        shared_pointers: set[str] = set()
        for path in shared_sources:
            code = strip_comments_and_strings(path.read_text(encoding="utf-8"))
            for match in re.finditer(r"\bchar\s+(\w+)\s*\[[^\]]*\]\s*;", code):
                shared_arrays.add(match.group(1))
            for match in re.finditer(r"\bchar\s*(?:const\s*)?\*\s*(\w+)", code):
                shared_pointers.add(match.group(1))
        for path in sorted(shared_main.glob("*.c")):
            findings.extend(check_compilability(path, shared_arrays, shared_pointers))

    # The rule is only meaningful if the lock is actually used somewhere.
    bridge = ACCESS_MAIN / "access_config_bridge.c"
    if not bridge.exists():
        findings.append(Finding(bridge, 1, "access_config_bridge.c is missing"))
        return findings
    bridge_code = strip_comments_and_strings(bridge.read_text(encoding="utf-8"))
    if not re.search(rf"\b{LOCK}\s*\(", bridge_code):
        findings.append(
            Finding(
                bridge,
                1,
                "the access lock is never taken, so this verifier would pass "
                "vacuously; refusing to report success",
            )
        )
    return findings


def main(argv: list[str]) -> int:
    verbose = "--verbose" in argv or "-v" in argv
    sources = sorted(ACCESS_MAIN.glob("*.c")) + sorted(ACCESS_MAIN.glob("*.h"))
    if not sources:
        print("No access sources found.", file=sys.stderr)
        return 1

    findings = collect_findings()

    if findings:
        print(f"Access lock discipline FAILED with {len(findings)} finding(s):")
        for finding in findings:
            print(f"  {finding.render()}")
        return 1

    checked_funcs = sum(len(iter_functions(strip_comments_and_strings(p.read_text())))
                        for p in sources if p.suffix == ".c")
    if verbose:
        for path in sources:
            print(f"  ok  {path.relative_to(REPO_ROOT)}")
    print(
        f"Access lock discipline OK: {len(sources)} files, {checked_funcs} functions, "
        f"no re-entrant lock use and every lock released."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
