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
  6. No `snprintf` writes a literal format into a buffer too small for its
     worst case (`-Werror=format-truncation`). Two of these shipped: a 6-byte
     `hhmm` for a minutes-of-day value that can be 4 digits, and a 37-byte
     `batch_id` for a format that produces 46 characters.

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


def clamped_locals(source: str) -> dict[str, int]:
    """Locals whose value is provably bounded: `const unsigned x = expr % 1440u;`

    This is the pattern the sources use, because it is also the only form the C
    compiler will accept under `-Werror=format-truncation`: an inline
    `% 1440u / 60u` in an argument list gives it no usable bound.
    """
    bounds: dict[str, int] = {}
    for match in re.finditer(
        r"\b(?:const\s+)?(?:unsigned|uint\w+_t|int|size_t)\s+(\w+)\s*=\s*"
        r"[^;]*?%\s*(\d+)u?\s*;",
        source,
    ):
        bounds[match.group(1)] = int(match.group(2)) - 1
    for match in re.finditer(
        r"\b(?:const\s+)?(?:unsigned|uint\w+_t|int|size_t)\s+(\w+)\s*=\s*"
        r"[^;]*?&\s*0x([0-9A-Fa-f]+)u?\s*;",
        source,
    ):
        bounds.setdefault(match.group(1), int(match.group(2), 16))
    return bounds


def worst_case_digits(
    argument: str, conversion: str = "u", locals_bounds: dict[str, int] | None = None
) -> int:
    """Upper bound on the digits a printf integer argument can print.

    GCC reasons about the *expression*, so `(unsigned)(x) % 1440u` is provably
    4 digits while a bare `(unsigned)x` is not. Rather than pad buffers to hide
    the uncertainty, the sources make the bound explicit and this mirrors it.
    """
    expr = argument.strip()
    # A plain integer literal is its own bound (and has no `%` to parse).
    if re.fullmatch(r"\d+[uUlL]*", expr):
        literal = re.match(r"\d+", expr).group(0)
        return len(literal)
    bound: int | None = None
    modulo = re.search(r"%\s*(\d+)u?\b", expr)
    mask = re.search(r"&\s*0x([0-9A-Fa-f]+)u?\b", expr)
    if modulo:
        bound = int(modulo.group(1)) - 1
    elif mask:
        bound = int(mask.group(1), 16)
    elif locals_bounds:
        # `<clamped local>` or `<clamped local> / N`: division by N narrows the
        # value, so the bound carries through.
        local = re.fullmatch(
            # The cast is optional: `clamped_min / 60u` has no type keyword, and
            # requiring one silently skipped every real call site.
            r"(?:\(?\s*(?:unsigned|int|size_t)\s*\)?)?\s*(\w+)"
            r"(?:\s*/\s*(\d+)u?)?",
            expr,
        )
        if local and local.group(1) in locals_bounds:
            bound = locals_bounds[local.group(1)]
            if local.group(2):
                divisor = int(local.group(2))
                if divisor > 1:
                    bound //= divisor

    if conversion in ("x", "X"):
        if bound is None:
            return 8
        return max(1, (bound.bit_length() + 3) // 4)
    if bound is None:
        return 10
    return len(str(bound))


def worst_case_width(
    spec: str, argument: str = "", locals_bounds: dict[str, int] | None = None
) -> int | None:
    """Worst-case printable width of one printf conversion spec."""
    match = re.match(r"%([-+ #0]*)(\d*)(?:\.(\d+))?(?:hh|h|ll|l|z|j|t)?([diouxXcs%])", spec)
    if not match:
        return None
    width, conversion = match.group(2), match.group(4)
    if conversion == "%":
        return 0
    if conversion == "c":
        return 1
    if conversion == "s":
        # A string with no precision can be arbitrarily long.
        return None
    digits = worst_case_digits(argument, conversion, locals_bounds)
    # A `%02u` field pads to at least 2, but never widens beyond the value bound.
    field_width = int(width) if width else 0
    return max(min(field_width, digits), digits)


def check_format_truncation(path: Path) -> list[Finding]:
    """Flag `snprintf` calls whose literal format cannot fit the destination.

    This one reads the raw source. The other checks blank out string literals so a
    log message cannot look like code, but here the format string *is* the subject,
    so stripping it would make the check match nothing and always pass.

    Statements are scanned rather than lines, because a policy time is formatted
    across three lines and the bounds that make it safe live in those arguments.
    """
    findings: list[Finding] = []
    raw = path.read_text(encoding="utf-8")
    lines = raw.splitlines()

    declarations: dict[str, int] = {}
    for line in lines:
        for match in re.finditer(r"\bchar\s+(\w+)\s*\[\s*(\d+)\s*\]", line):
            declarations[match.group(1)] = int(match.group(2))

    locals_bounds = clamped_locals(raw)

    # Join continuation lines so the argument list is visible in one string.
    statements: list[tuple[int, str]] = []
    buffer: list[str] = []
    start_line = 0
    for index, line in enumerate(lines, start=1):
        stripped = line.strip()
        if not buffer and "snprintf" not in stripped:
            continue
        if not buffer:
            start_line = index
        buffer.append(stripped)
        if stripped.endswith(";"):
            statements.append((start_line, " ".join(buffer)))
            buffer = []
    if buffer:
        statements.append((start_line, " ".join(buffer)))

    call_re = re.compile(
        r'snprintf\s*\(\s*(\w+)\s*,\s*sizeof\s*\(\s*\1\s*\)\s*,\s*'
        r'"((?:[^"\\]|\\.)*)"\s*(?:,\s*(.*?))?\)\s*;'
    )
    spec_re = re.compile(r"%[-+ #0]*\d*(?:\.\d+)?(?:hh|h|ll|l|z|j|t)?[diouxXcs%]")

    for line_number, statement in statements:
        for match in call_re.finditer(statement):
            buffer_name, fmt = match.group(1), match.group(2)
            if buffer_name not in declarations:
                continue
            size = declarations[buffer_name]
            arguments = [a.strip() for a in (match.group(3) or "").split(",")]
            argument_index = 0
            needed = 0
            consumed = 0
            unknown = False
            while consumed < len(fmt):
                if fmt[consumed] == "%":
                    spec = spec_re.match(fmt, consumed)
                    if not spec:
                        unknown = True
                        break
                    argument = (
                        arguments[argument_index]
                        if argument_index < len(arguments)
                        else ""
                    )
                    argument_index += 1
                    width = worst_case_width(spec.group(0), argument, locals_bounds)
                    if width is None:
                        unknown = True
                        break
                    needed += width
                    consumed = spec.end()
                else:
                    needed += 1
                    consumed += 1
            if unknown or needed + 1 <= size:
                continue
            findings.append(
                Finding(
                    path,
                    line_number,
                    f"`{buffer_name}[{size}]` cannot hold \"{fmt}\" (needs up to "
                    f"{needed + 1} bytes); ESP-IDF rejects this with "
                    f"-Werror=format-truncation.",
                )
            )
    return findings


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
            findings.extend(check_format_truncation(path))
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
