#!/usr/bin/env python3
"""Generate Python and TypeScript protocol specs from spec/protocol.json.

Usage:
    python scripts/codegen.py          # Generate/update files in place
    python scripts/codegen.py --check  # Exit non-zero with diff if out of sync
"""

from __future__ import annotations

import argparse
import difflib
import json
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
SPEC_PATH = ROOT / "spec" / "protocol.json"
PY_OUT = ROOT / "tapgrant" / "_spec.py"
TS_OUT = ROOT / "ts" / "src" / "spec.ts"


def _py_str(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def _py_literal(values: list[str]) -> str:
    return f"Literal[{', '.join(_py_str(v) for v in values)}]"


def _py_tuple(values: list[str]) -> str:
    if len(values) == 1:
        return f"({_py_str(values[0])},)"
    return f"({', '.join(_py_str(v) for v in values)})"


def _py_value(value: Any, indent: int = 0) -> str:
    pad = " " * indent
    inner = " " * (indent + 4)
    if isinstance(value, bool):
        return "True" if value else "False"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        return _py_str(value)
    if isinstance(value, list):
        if not value:
            return "[]"
        if all(isinstance(v, (str, int, bool)) for v in value):
            return "[" + ", ".join(_py_value(v) for v in value) + "]"
        items = ",\n".join(f"{inner}{_py_value(v, indent + 4)}" for v in value)
        return f"[\n{items},\n{pad}]"
    if isinstance(value, dict):
        if not value:
            return "{}"
        lines = [f"{inner}{_py_str(k)}: {_py_value(v, indent + 4)}," for k, v in value.items()]
        return "{\n" + "\n".join(lines) + f"\n{pad}}}"
    raise TypeError(f"Unsupported value type: {type(value)!r}")


def render_python(spec: dict[str, Any]) -> str:
    uc = spec["user_code"]
    defaults = spec["defaults"]
    enums = spec["enums"]
    errors = spec["errors"]
    error_codes = list(errors.keys())
    error_statuses = {k: int(v["status"]) for k, v in errors.items()}

    lines = [
        "# GENERATED FROM spec/protocol.json — DO NOT EDIT BY HAND",
        '"""Generated tapgrant protocol constants and type aliases."""',
        "",
        "from __future__ import annotations",
        "",
        "from typing import Any, Literal",
        "",
        f"PROTOCOL_VERSION: str = {_py_str(spec['version'])}",
        "",
        f"USER_CODE_ALPHABET: str = {_py_str(uc['alphabet'])}",
        f"USER_CODE_LENGTH: int = {uc['length']}",
        f"USER_CODE_GROUP_SIZE: int = {uc['group_size']}",
        f"USER_CODE_SEPARATOR: str = {_py_str(uc['separator'])}",
        "",
        f"DEFAULT_EXPIRES_IN: int = {defaults['expires_in']}",
        f"DEFAULT_INTERVAL: int = {defaults['interval']}",
        f"DEFAULT_SLOWER_INTERVAL_STEP: int = {defaults['slower_interval_step']}",
        f"DEFAULT_MAX_CODE_ATTEMPTS: int = {defaults['max_code_attempts']}",
        f"DEFAULT_LINK_SECRET_BYTES: int = {defaults['link_secret_bytes']}",
        f"DEFAULT_DEVICE_CODE_BYTES: int = {defaults['device_code_bytes']}",
        f"DEFAULT_SEAT_BYTES: int = {defaults['seat_bytes']}",
        f"DEFAULT_DEVICE_CODE_PREFIX: str = {_py_str(defaults['device_code_prefix'])}",
        f"DEFAULT_LINK_SECRET_PREFIX: str = {_py_str(defaults['link_secret_prefix'])}",
        f"DEFAULT_SEAT_PREFIX: str = {_py_str(defaults['seat_prefix'])}",
        f"DEFAULT_COOKIE_NAME: str = {_py_str(defaults['cookie_name'])}",
        f"DEFAULT_QUERY_PARAM: str = {_py_str(defaults['query_param'])}",
        "",
        f"ACTION_DESCRIPTOR_VERSION: int = {int(spec['action_descriptor']['version'])}",
        f"ACTION_DESCRIPTOR_REQUIRED: tuple[str, ...] = {_py_tuple(spec['action_descriptor']['required_fields'])}",
        f"ACTION_DESCRIPTOR_OPTIONAL: tuple[str, ...] = {_py_tuple(spec['action_descriptor']['optional_fields'])}",
        "",
        f"ASK_LIMITS: dict[str, int] = {_py_value(spec['ask'])}",
        "",
        f"LINK_MODES: tuple[str, ...] = {_py_tuple(enums['link_modes'])}",
        f"CODE_MODES: tuple[str, ...] = {_py_tuple(enums['code_modes'])}",
        f"GRANT_PURPOSES: tuple[str, ...] = {_py_tuple(enums['grant_purposes'])}",
        f"REV_RANKS: tuple[str, ...] = {_py_tuple(enums['rev_ranks'])}",
        f"SESSION_STATES: tuple[str, ...] = {_py_tuple(enums['session_states'])}",
        "",
        f"LinkMode = {_py_literal(enums['link_modes'])}",
        f"CodeMode = {_py_literal(enums['code_modes'])}",
        f"GrantPurpose = {_py_literal(enums['grant_purposes'])}",
        f"RevRank = {_py_literal(enums['rev_ranks'])}",
        f"SessionState = {_py_literal(enums['session_states'])}",
        f"ErrorCode = {_py_literal(error_codes)}",
        "",
        f"REV_LABELS: dict[str, str] = {_py_value(spec['rev_labels'])}",
        "",
        f"POLICIES: dict[str, dict[str, Any]] = {_py_value(spec['policies'])}",
        "",
        f"ENDPOINTS: dict[str, dict[str, Any]] = {_py_value(spec['endpoints'])}",
        "",
        f"ERRORS: dict[str, dict[str, Any]] = {_py_value(errors)}",
        "",
        f"ERROR_STATUS_CODES: dict[str, int] = {_py_value(error_statuses)}",
        "",
        f"SECURITY_HEADERS: dict[str, str] = {_py_value(spec['security_headers'])}",
        "",
    ]
    return "\n".join(lines)


def _ts_json(value: Any) -> str:
    return json.dumps(value, indent=2, ensure_ascii=False)


def render_typescript(spec: dict[str, Any]) -> str:
    enums = spec["enums"]
    lines = [
        "// GENERATED FROM spec/protocol.json — DO NOT EDIT BY HAND",
        "",
        f"export const PROTOCOL_VERSION = {json.dumps(spec['version'])} as const;",
        "",
        f"export const USER_CODE = {_ts_json(spec['user_code'])} as const;",
        "",
        f"export const DEFAULTS = {_ts_json(spec['defaults'])} as const;",
        "",
        f"export const ACTION_DESCRIPTOR = {_ts_json(spec['action_descriptor'])} as const;",
        "",
        f"export const ASK_LIMITS = {_ts_json(spec['ask'])} as const;",
        "",
        f"export const LINK_MODES = {json.dumps(enums['link_modes'])} as const;",
        f"export const CODE_MODES = {json.dumps(enums['code_modes'])} as const;",
        f"export const GRANT_PURPOSES = {json.dumps(enums['grant_purposes'])} as const;",
        f"export const REV_RANKS = {json.dumps(enums['rev_ranks'])} as const;",
        f"export const SESSION_STATES = {json.dumps(enums['session_states'])} as const;",
        "",
        "export type LinkMode = (typeof LINK_MODES)[number];",
        "export type CodeMode = (typeof CODE_MODES)[number];",
        "export type GrantPurpose = (typeof GRANT_PURPOSES)[number];",
        "export type RevRank = (typeof REV_RANKS)[number];",
        "export type SessionState = (typeof SESSION_STATES)[number];",
        "",
        f"export const REV_LABELS = {_ts_json(spec['rev_labels'])} as const;",
        "",
        f"export const POLICIES = {_ts_json(spec['policies'])} as const;",
        "",
        "export type PolicyName = keyof typeof POLICIES;",
        "",
        f"export const ENDPOINTS = {_ts_json(spec['endpoints'])} as const;",
        "",
        f"export const ERRORS = {_ts_json(spec['errors'])} as const;",
        "",
        "export type ErrorCode = keyof typeof ERRORS;",
        "",
        f"export const SECURITY_HEADERS = {_ts_json(spec['security_headers'])} as const;",
        "",
    ]
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate Python and TypeScript protocol specs.")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify generated files are up to date with spec/protocol.json.",
    )
    args = parser.parse_args(argv)

    spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
    targets = [
        (PY_OUT, render_python(spec)),
        (TS_OUT, render_typescript(spec)),
    ]

    if args.check:
        out_of_sync = False
        for path, expected in targets:
            rel = path.relative_to(ROOT)
            if not path.exists():
                print(f"MISSING: {rel} (run `python scripts/codegen.py`)", file=sys.stderr)
                out_of_sync = True
                continue
            actual = path.read_text(encoding="utf-8")
            if actual != expected:
                diff = difflib.unified_diff(
                    actual.splitlines(keepends=True),
                    expected.splitlines(keepends=True),
                    fromfile=f"a/{rel}",
                    tofile=f"b/{rel}",
                )
                print(f"OUT OF SYNC: {rel}", file=sys.stderr)
                sys.stderr.writelines(diff)
                out_of_sync = True
        if out_of_sync:
            print("Generated files are out of sync with spec/protocol.json. Run `python scripts/codegen.py`.", file=sys.stderr)
            return 1
        print("OK: generated files match spec/protocol.json")
        return 0

    for path, content in targets:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        print(f"Wrote {path.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
