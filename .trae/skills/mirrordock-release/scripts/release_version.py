#!/usr/bin/env python3
"""Check or synchronize MirrorDock desktop release version fields."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
PACKAGE = ROOT / "package.json"
TAURI = ROOT / "src-tauri" / "tauri.conf.json"
CARGO = ROOT / "src-tauri" / "Cargo.toml"
LOCK = ROOT / "src-tauri" / "Cargo.lock"
AURORA = ROOT / "aurora.html"
VERSION_RE = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")


def require_repo() -> None:
    if not PACKAGE.is_file() or not CARGO.is_file():
        raise SystemExit(f"Cannot locate MirrorDock repository from {__file__}")


def read_json_version(path: Path) -> str:
    with path.open(encoding="utf-8") as handle:
        value = json.load(handle).get("version")
    if not isinstance(value, str):
        raise ValueError(f"{path}: missing string version")
    return value


def read_cargo_version(text: str) -> str:
    section = re.search(r"(?ms)^\[package\]\s*\n(.*?)(?=^\[|\Z)", text)
    if section is None:
        raise ValueError("src-tauri/Cargo.toml: [package] section not found")
    match = re.search(r'(?m)^version\s*=\s*"([^"]+)"', section.group(1))
    if match is None:
        raise ValueError("src-tauri/Cargo.toml: package version not found")
    return match.group(1)


def read_lock_version(text: str) -> str:
    match = re.search(
        r'(?ms)^\[\[package\]\]\s*\nname = "mirrordock"\s*\nversion = "([^"]+)"',
        text,
    )
    if match is None:
        raise ValueError("src-tauri/Cargo.lock: mirrordock package version not found")
    return match.group(1)


def read_aurora_version(text: str) -> str:
    match = re.search(r"live\?'MirrorDock (\d+\.\d+\.\d+)'", text)
    if match is None:
        raise ValueError("aurora.html: live MirrorDock status version not found")
    return match.group(1)


def read_versions() -> dict[Path, str]:
    return {
        PACKAGE: read_json_version(PACKAGE),
        TAURI: read_json_version(TAURI),
        CARGO: read_cargo_version(CARGO.read_text(encoding="utf-8")),
        LOCK: read_lock_version(LOCK.read_text(encoding="utf-8")),
        AURORA: read_aurora_version(AURORA.read_text(encoding="utf-8")),
    }


def replace_named(path: Path, pattern: str, version: str) -> bool:
    text = path.read_text(encoding="utf-8")
    compiled = re.compile(pattern, re.MULTILINE | re.DOTALL)
    matches = list(compiled.finditer(text))
    if len(matches) != 1:
        raise ValueError(f"{path}: expected one version target, found {len(matches)}")
    match = matches[0]
    if match.group("version") == version:
        return False
    start, end = match.span("version")
    updated = text[:start] + version + text[end:]
    path.write_text(updated, encoding="utf-8")
    return True


def replace_cargo_version(version: str) -> bool:
    text = CARGO.read_text(encoding="utf-8")
    section = re.search(r"(?ms)^\[package\]\s*\n(.*?)(?=^\[|\Z)", text)
    if section is None:
        raise ValueError("src-tauri/Cargo.toml: [package] section not found")
    match = re.search(r'(?m)^version\s*=\s*"([^"]+)"', section.group(1))
    if match is None:
        raise ValueError("src-tauri/Cargo.toml: package version not found")
    if match.group(1) == version:
        return False
    start = section.start(1) + match.start(1)
    end = section.start(1) + match.end(1)
    CARGO.write_text(text[:start] + version + text[end:], encoding="utf-8")
    return True


def sync_json(path: Path, version: str) -> bool:
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("version") == version:
        return False
    data["version"] = version
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return True


def cmd_check(expected: str | None) -> int:
    versions = read_versions()
    for path, version in versions.items():
        print(f"{path.relative_to(ROOT)}: {version}")
    distinct = set(versions.values())
    errors: list[str] = []
    if len(distinct) != 1:
        errors.append(f"version fields differ: {sorted(distinct)}")
    if expected is not None and distinct != {expected}:
        errors.append(f"expected {expected}, found {sorted(distinct)}")
    if errors:
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1
    print(f"OK: all desktop version fields are {next(iter(distinct))}")
    return 0


def cmd_set(version: str) -> int:
    if VERSION_RE.fullmatch(version) is None:
        raise SystemExit(f"version must be X.Y.Z without a prerelease suffix: {version}")
    changed = [
        sync_json(PACKAGE, version),
        sync_json(TAURI, version),
        replace_cargo_version(version),
        replace_named(
            LOCK,
            r'(?ms)^\[\[package\]\]\s*\nname = "mirrordock"\s*\nversion = "(?P<version>[^"]+)"',
            version,
        ),
        replace_named(
            AURORA,
            r"live\?'MirrorDock (?P<version>\d+\.\d+\.\d+)'",
            version,
        ),
    ]
    assert len(changed) == 5
    for path, did_change in zip([PACKAGE, TAURI, CARGO, LOCK, AURORA], changed):
        print(f"{'updated' if did_change else 'unchanged'}: {path.relative_to(ROOT)}")
    return cmd_check(version)


def main() -> int:
    require_repo()
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    check = subparsers.add_parser("check", help="verify all desktop version fields agree")
    check.add_argument("--expected", help="required X.Y.Z version")
    set_parser = subparsers.add_parser("set", help="synchronize all desktop version fields")
    set_parser.add_argument("version", help="X.Y.Z without -beta")
    args = parser.parse_args()
    if args.command == "check":
        return cmd_check(args.expected)
    return cmd_set(args.version)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
