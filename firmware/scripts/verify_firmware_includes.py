#!/usr/bin/env python3
"""Verify that every firmware C source can see what it uses.

Why this exists
---------------
A project function called without the header that declares it is an *implicit
declaration*, and a project type used without its header is an *unknown type
name*. Neither can be caught by the host-side C tests — they compile only the
`*_logic.c` files, never `main.c` or `access_main.c` — and `idf.py` is not
available on developer machines or in this workspace. The mistake therefore
survives every local check and fails in the GitHub firmware build:

    firmware/access/main/access_main.c:611: error: implicit declaration of
    function 'hc_runtime_health_bind_task'

That is the exact error this verifier was written for. Three sources had the
defect: `access_main.c` and `main.c` called `hc_runtime_health_bind_task()`
without including `runtime_health.h`, and `pairing_client.c` used the
`hc_runtime_health_t` type and `hc_collect_runtime_health()` the same way.

What it checks
--------------
1. **Calls.** Every function a project header declares must be declared *in
   scope* wherever it is called. Scope is the headers the source includes,
   followed transitively. Headers from ESP-IDF (or generated during the build)
   are ignored: their contents are the compiler's business, not this check's.
2. **Types.** Same rule for project `*_t` typedefs.
3. **Definitions.** Every function a project header declares must be defined in
   some firmware source (`static inline` in a header counts). A prototype with
   no definition is an undefined reference at link time — the other way a
   firmware build fails after all host tests pass.

Exit status is 0 when everything resolves, 1 otherwise (one line per problem,
with the same `file:line` the compiler reports).
"""

from __future__ import annotations

import argparse
import os
import re
import sys

SOURCE_DIRS = ("firmware/main", "firmware/access/main")
HEADER_DIRS = ("firmware/main", "firmware/access/main", "firmware/main/generated")

INCLUDE = re.compile(r'#\s*include\s+"([^"]+)"')
CALL = re.compile(r"\b([A-Za-z_]\w*)\s*\(")
# The identifier that names a function in `const char *name(args)`.
DECLARATION_NAME = re.compile(r"([A-Za-z_]\w*)\s*\(")
# `typedef struct { ... } name_t;` and `typedef unsigned int name_t;`
TYPEDEF_END = re.compile(r"\}\s*([A-Za-z_]\w*_t)\s*;")
TYPEDEF_PLAIN = re.compile(r"typedef\s+[\w\s\*]*?\b([A-Za-z_]\w*_t)\b\s*;")

# C keywords, type words and compiler attributes that look like calls to a
# naive parser. None of them can name a function of ours.
NOT_FUNCTIONS = {
    "if", "for", "while", "switch", "return", "sizeof", "do", "else", "case",
    "defined", "typedef", "struct", "union", "enum", "typeof", "__typeof__",
    "_Static_assert", "static_assert", "alignof", "_Alignof", "offsetof",
    "void", "int", "char", "short", "long", "float", "double", "unsigned",
    "signed", "bool", "_Bool", "size_t", "__attribute__", "__declspec",
    "_Pragma", "__pragma", "alignas", "_Alignas", "extern",
}


def strip_comments(text: str) -> str:
    """Blank out comments, preserving newlines so reported line numbers match.

    A prototype quoted inside prose must not be read as code, but deleting a
    comment would shift every later line and make the verifier's `file:line`
    disagree with the compiler's.
    """

    def blank(match: re.Match[str]) -> str:
        return re.sub(r"[^\n]", " ", match.group(0))

    text = re.sub(r"/\*.*?\*/", blank, text, flags=re.S)
    return re.sub(r"//[^\n]*", blank, text)


def strip_directives(text: str) -> str:
    """Blank out preprocessor lines, keeping line numbers intact.

    `#define HC_X(...) do { ... } while (0)` bodies are not code: they would
    otherwise be read as top-level statements, and a macro's braces would leave
    the scanner one level deep when the next real function starts.
    """
    lines = text.splitlines()
    blanked = list(lines)
    index = 0
    while index < len(lines):
        if lines[index].lstrip().startswith("#"):
            blanked[index] = " " * len(lines[index])
            while lines[index].rstrip().endswith("\\") and index + 1 < len(lines):
                index += 1
                blanked[index] = " " * len(lines[index])
        index += 1
    return "\n".join(blanked)


def prepare(text: str) -> str:
    """Comment- and directive-free source with the original line layout."""
    return strip_directives(strip_comments(text))


def top_level_chunks(text: str):
    """Yield `(chunk, terminator)` for top-level code, terminator in {`{`, `;`}.

    `extern "C" { ... }` is transparent: headers wrap their whole interface in
    it, so its braces must not turn every prototype into "inside a function".
    An actual function body *is* opaque, which is what keeps a call such as
    `memcpy(a, b, n);` inside a header's `static inline` helper from being
    mistaken for a prototype of `memcpy`.
    """
    stack: list[bool] = []  # True = opaque scope, False = transparent extern "C"
    buffer: list[str] = []
    inside = lambda: any(stack)  # noqa: E731 - local predicate, kept terse
    index = 0
    length = len(text)
    while index < length:
        char = text[index]
        if char in "\"'":
            quote = char
            buffer.append(char)
            index += 1
            while index < length:
                buffer.append(text[index])
                if text[index] == "\\" and index + 1 < length:
                    index += 1
                    buffer.append(text[index])
                elif text[index] == quote:
                    break
                index += 1
            index += 1
            continue
        if char == "{":
            head = "".join(buffer)
            if not inside() and re.search(r'extern\s*"C"\s*$', head):
                stack.append(False)
                buffer = []
            elif not inside():
                yield head, "{"
                stack.append(True)
                buffer = []
            else:
                buffer.append(char)
                stack.append(True)
            index += 1
            continue
        if char == "}":
            if stack:
                stack.pop()
            if not inside():
                # Closing a body/aggregate ends that declaration: without this,
                # the body text would be prepended to the next prototype and the
                # declaration's name would be read from a call inside the body.
                buffer = []
            index += 1
            continue
        if char == ";" and not inside():
            yield "".join(buffer), ";"
            buffer = []
            index += 1
            continue
        buffer.append(char)
        index += 1
    if buffer:
        yield "".join(buffer), "eof"


def declaration_name(chunk: str) -> str | None:
    """The function a declaration chunk names, or None.

    The *last* candidate wins: a chunk may still carry a fragment of the
    previous declaration (`} while (0)` from a `do { ... } while` block), and
    the declarator is always the identifier closest to its parameter list.
    """
    for match in reversed(list(DECLARATION_NAME.finditer(chunk))):
        name = match.group(1)
        if name in NOT_FUNCTIONS or name.startswith("HC_"):
            continue
        return name
    return None


def declared_names(text: str) -> set[str]:
    """Function names a translation unit declares at top level."""
    names: set[str] = set()
    for chunk, terminator in top_level_chunks(text):
        if terminator == "eof":
            continue
        name = declaration_name(chunk)
        if name:
            names.add(name)
    return names


def declared_types(text: str) -> set[str]:
    """Project typedef names (`*_t`) a translation unit declares."""
    return set(TYPEDEF_END.findall(text)) | set(TYPEDEF_PLAIN.findall(text))


def collect_headers(root: str) -> dict[str, str]:
    """Map header basename -> path, over every include directory the build uses."""
    headers: dict[str, str] = {}
    for rel_dir in HEADER_DIRS:
        directory = os.path.join(root, rel_dir)
        if not os.path.isdir(directory):
            continue
        for name in sorted(os.listdir(directory)):
            if name.endswith(".h"):
                headers.setdefault(name, os.path.join(directory, name))
    return headers


def transitive_includes(
    name: str, includes: dict[str, set[str]], headers: dict[str, str]
) -> set[str]:
    """Every project header reachable from `name`, excluding `name` itself."""
    seen: set[str] = set()
    stack = list(includes.get(name, ()))
    while stack:
        current = stack.pop()
        if current in seen or current not in headers:
            continue
        seen.add(current)
        stack.extend(includes.get(current, ()))
    return seen


def source_files(root: str):
    """Yield (repository-relative path, absolute path) for every firmware .c."""
    for rel_dir in SOURCE_DIRS:
        directory = os.path.join(root, rel_dir)
        if not os.path.isdir(directory):
            continue
        for name in sorted(os.listdir(directory)):
            if name.endswith(".c"):
                path = os.path.join(directory, name)
                yield os.path.relpath(path, root).replace(os.sep, "/"), path


def check_file(
    path: str,
    text: str,
    includes_text: str,
    headers: dict[str, str],
    declared: dict[str, set[str]],
    types: dict[str, set[str]],
    includes: dict[str, set[str]],
    project_names: set[str],
    project_types: set[str],
) -> list[tuple[str, int, str]]:
    own_functions = declared_names(text)
    own_types = declared_types(text)

    functions_in_scope: set[str] = set()
    types_in_scope: set[str] = set()
    for name in INCLUDE.findall(includes_text):
        if name not in headers:
            # An IDF header, or one generated during the build: not our business.
            continue
        functions_in_scope |= declared[name]
        types_in_scope |= types[name]
        for nested in transitive_includes(name, includes, headers):
            functions_in_scope |= declared[nested]
            types_in_scope |= types[nested]

    problems: list[tuple[str, int, str]] = []
    for match in CALL.finditer(text):
        function = match.group(1)
        if function not in project_names or function in own_functions:
            continue
        if function in functions_in_scope:
            continue
        line = text[: match.start()].count("\n") + 1
        problems.append(
            (
                path,
                line,
                f"{function}() is called without a declaration in scope — "
                "include the header that declares it",
            )
        )

    for name in sorted(project_types - types_in_scope - own_types):
        match = re.search(rf"\b{re.escape(name)}\b", text)
        if not match:
            continue
        line = text[: match.start()].count("\n") + 1
        problems.append(
            (
                path,
                line,
                f"{name} is used without its declaration in scope — "
                "include the header that defines it",
            )
        )

    problems.sort(key=lambda problem: problem[1])
    return problems


def verify(
    root: str,
) -> tuple[list[tuple[str, int, str]], list[tuple[str, str]], int, int]:
    """Return (in-scope problems, declared-but-undefined, sources, headers)."""
    headers = collect_headers(root)
    declared: dict[str, set[str]] = {}
    types: dict[str, set[str]] = {}
    includes: dict[str, set[str]] = {}
    header_prototypes: list[tuple[str, str]] = []
    inline_names: set[str] = set()

    for name, path in headers.items():
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            raw = handle.read()
        includes[name] = set(INCLUDE.findall(strip_comments(raw)))
        body = prepare(raw)
        declared[name] = declared_names(body)
        types[name] = declared_types(body)
        for chunk, terminator in top_level_chunks(body):
            function = declaration_name(chunk)
            if not function:
                continue
            if terminator == "{":
                inline_names.add(function)
            elif terminator == ";":
                header_prototypes.append(
                    (os.path.relpath(path, root).replace(os.sep, "/"), function)
                )

    project_names: set[str] = set()
    for names in declared.values():
        project_names |= names
    project_types: set[str] = set()
    for names in types.values():
        project_types |= names

    problems: list[tuple[str, int, str]] = []
    definitions: set[str] = set()
    sources = 0
    for relative, path in source_files(root):
        sources += 1
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            raw = handle.read()
        body = prepare(raw)
        for chunk, terminator in top_level_chunks(body):
            if terminator != "{":
                continue
            function = declaration_name(chunk)
            if function:
                definitions.add(function)
        problems.extend(
            check_file(
                relative,
                body,
                strip_comments(raw),
                headers,
                declared,
                types,
                includes,
                project_names,
                project_types,
            )
        )

    missing_definitions = sorted(
        (path, function)
        for path, function in header_prototypes
        if function not in definitions and function not in inline_names
    )
    return problems, missing_definitions, sources, len(declared)


def main() -> int:
    default_root = os.path.dirname(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    )
    parser = argparse.ArgumentParser(description="Firmware include verification")
    parser.add_argument("--root", default=default_root, help="repository root")
    args = parser.parse_args()

    problems, missing_definitions, sources, header_count = verify(args.root)
    for path, line, message in problems:
        print(f"{path}:{line}: {message}", file=sys.stderr)
    for path, function in missing_definitions:
        print(
            f"{path}: {function}() is declared but never defined in "
            f"{' or '.join(SOURCE_DIRS)} — the link step will fail",
            file=sys.stderr,
        )
    if problems or missing_definitions:
        print(
            "Firmware include verification FAILED: "
            f"{len(problems)} unresolved use(s), "
            f"{len(missing_definitions)} undefined declaration(s).",
            file=sys.stderr,
        )
        return 1

    print(
        "Firmware include verification OK: "
        f"{sources} sources, {header_count} headers, every project call and type "
        "declared in scope and every declaration defined."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
