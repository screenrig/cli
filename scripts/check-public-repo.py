#!/usr/bin/env python3
"""Fail closed when the CLI repository is not safe as a public standalone repo."""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
EXPECTED_REPOSITORY = "git+https://github.com/screenrig/cli.git"
PLACEHOLDER_VERSION = "0.1.0"
TEXT_SUFFIXES = {"", ".cjs", ".js", ".json", ".md", ".mjs", ".py", ".sh", ".toml", ".ts", ".yaml", ".yml"}
IGNORED_PARTS = {".git", ".tmp", "dist", "node_modules", "out", "runs"}


def git(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=ROOT,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )


def worktree_files() -> list[Path]:
    return sorted(
        path
        for path in ROOT.rglob("*")
        if path.is_file() and not any(part in IGNORED_PARTS for part in path.relative_to(ROOT).parts)
    )


def check_metadata(errors: list[str]) -> None:
    try:
        package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
        lock = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        errors.append(f"package metadata is unreadable: {exc}")
        return

    expected = {
        "name": "screenrig",
        "version": PLACEHOLDER_VERSION,
        "private": False,
        "license": "Apache-2.0",
        "engines": {"node": "^22.24.0 || ^24.24.0 || >=26.15.0"},
    }
    for field, value in expected.items():
        if package.get(field) != value:
            errors.append(f"package.json {field!r} must be {value!r}")
    repository = package.get("repository")
    if not isinstance(repository, dict) or repository.get("url") != EXPECTED_REPOSITORY:
        errors.append(f"package.json repository.url must be {EXPECTED_REPOSITORY}")
    if package.get("publishConfig") != {
        "access": "public",
        "provenance": True,
        "registry": "https://registry.npmjs.org/",
    }:
        errors.append("package.json publishConfig must require public npm access and provenance")
    if not str((package.get("scripts") or {}).get("check", "")).endswith("npm audit --audit-level=high"):
        errors.append("package.json scripts.check must end with npm audit --audit-level=high")
    package_files = package.get("files") or []
    if not isinstance(package_files, list) or "SECURITY.md" not in package_files:
        errors.append("package.json files must include SECURITY.md in the public npm package")
    try:
        commands = (ROOT / "src" / "commands.ts").read_text(encoding="utf-8")
        version_source = (ROOT / "src" / "version.ts").read_text(encoding="utf-8")
    except OSError as exc:
        errors.append(f"CLI version source is unreadable: {exc}")
    else:
        if 'from "./version.js"' not in commands or "CLI_VERSION" not in commands:
            errors.append("commands.ts must read CLI_VERSION from src/version.ts")
        if f'export const PLACEHOLDER_VERSION = "{PLACEHOLDER_VERSION}";' not in version_source:
            errors.append("src/version.ts must keep the committed 0.1.0 placeholder")
        if "export function resolveCliVersion" not in version_source:
            errors.append("src/version.ts must resolve the stamped or YY.MM.0-dev product version")
        if f'export const CLI_VERSION = "{PLACEHOLDER_VERSION}";' in commands:
            errors.append("commands.ts must not freeze CLI_VERSION to the committed placeholder")

    root_lock = (lock.get("packages") or {}).get("") or {}
    for field in ("name", "version", "license", "engines"):
        if root_lock.get(field) != package.get(field):
            errors.append(f"package-lock.json root {field!r} drifts from package.json")


def check_public_tree(errors: list[str]) -> None:
    for required in ("LICENSE", "README.md", "SECURITY.md", ".gitleaks.toml"):
        if not (ROOT / required).is_file():
            errors.append(f"missing public root file: {required}")
    workflow_path = ROOT / ".github" / "workflows" / "ci.yml"
    if not workflow_path.is_file():
        errors.append("missing public root file: .github/workflows/ci.yml")
    else:
        workflow = workflow_path.read_text(encoding="utf-8")
        for fact in (
            "fetch-depth: 0",
            "python3 scripts/check-public-repo.py",
            "npm run check",
            "name: screenrig-cli",
            "name: npm install (${{ matrix.os }}, Node 22.24.0)",
            'node-version: "22.24.0"',
            "os: [ubuntu-24.04, macos-15, windows-2022]",
            "npm run check:npm-install",
            "node scripts/check-npm-install.mjs --packed",
            'node-version: "^26.15.0"',
            "GIT_CONFIG_KEY_0: credential.https://github.com.helper",
            "gitleaks\" git",
            "contents: write",
            "node scripts/calver.mjs tag",
            "SCREENRIG_VERSION",
            "github.ref == 'refs/heads/main'",
        ):
            if fact not in workflow:
                errors.append(f"public CI is missing required gate: {fact}")
        if "github.run_number" in workflow:
            errors.append("public CI must not use github.run_number for CalVer")
    release_path = ROOT / "scripts" / "package-release.sh"
    if not release_path.is_file():
        errors.append("missing public packaging file: scripts/package-release.sh")
    else:
        release = release_path.read_text(encoding="utf-8")
        for fact in (
            "scripts/bundle-release.mjs",
            "scripts/check-release-artifact.mjs",
            "scripts/calver.mjs",
            "SCREENRIG_VERSION",
        ):
            if fact not in release:
                errors.append(f"CLI release packaging is missing required gate: {fact}")

    npm_release_path = ROOT / ".github" / "workflows" / "npm-release.yml"
    if not npm_release_path.is_file():
        errors.append("missing public npm release workflow: .github/workflows/npm-release.yml")
    else:
        npm_release = npm_release_path.read_text(encoding="utf-8")
        for fact in (
            "types: [published]",
            "github.event.release.prerelease == false",
            "workflow_dispatch:",
            "group: npm-publish-",
            "needs: [publish, live]",
            "id-token: write",
            'node-version: "^26.15.0"',
            "node scripts/check-release-tag.mjs",
            "node scripts/calver.mjs stamp",
            "npm publish --access public",
            "screenrig@${{ needs.publish.outputs.version }}",
            "ubuntu-24.04, macos-15, windows-2022",
            'node-version: "22.24.0"',
            "gh release upload",
        ):
            if fact not in npm_release:
                errors.append(f"npm release workflow is missing required gate: {fact}")
        # The publish step reads the one repository secret; no other token appears.
        publish_token = "NODE_AUTH_TOKEN: ${{ secrets.NPM_PUBLISH_TOKEN }}"
        if npm_release.count(publish_token) != 1:
            errors.append(f"npm release workflow must publish with exactly one {publish_token!r}")
        if "NODE_AUTH_TOKEN" in npm_release.replace(publish_token, "") or "NPM_TOKEN" in npm_release:
            errors.append("npm release workflow must not read any npm token but NPM_PUBLISH_TOKEN")

    for ci_file in (workflow_path, npm_release_path):
        if not ci_file.is_file():
            continue
        contents = ci_file.read_text(encoding="utf-8")
        if "npm install --global" in contents:
            errors.append(f"{ci_file.name} must use the npm bundled with Node")
        if contents.count("uses: actions/checkout@") != contents.count("persist-credentials: false"):
            errors.append(f"{ci_file.name} must drop checkout credentials")

    for required in (
        "RELEASING.md",
        "scripts/calver.mjs",
        "scripts/check-release-tag.mjs",
        "scripts/check-npm-install.mjs",
        "src/version.ts",
    ):
        if not (ROOT / required).is_file():
            errors.append(f"missing public npm release file: {required}")

    prohibited_names = {
        "SPLIT_" + "HANDOFF.md",
        "FABLE_REVIEW.md",
        "HAND" + "OFF.md",
    }
    forbidden_fragments = (
        "github.com/telemetry" + "OS/screenrig",
        "git@github.com:telemetry" + "OS/screenrig",
        "/home/" + "gersham/",
        ".codex-" + "tmp",
        ".test" + "runs/",
        "/api/" + "staff",
    )
    # assets/screenrig.runtime.js is contract-synced from backend (contracts.sha256)
    # and cannot be hand-edited in cli/; fix in backend and resync cleanly.
    stage_hostname = "stage." + "screenrig.ai"
    for path in worktree_files():
        relative = path.relative_to(ROOT)
        if relative.name in prohibited_names:
            errors.append(f"internal evidence file is not public: {relative}")
            continue
        if path.suffix.lower() not in TEXT_SUFFIXES:
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        for fragment in forbidden_fragments:
            if fragment in text:
                errors.append(f"private reference {fragment!r} in {relative}")
        if relative != Path("assets/screenrig.runtime.js") and stage_hostname in text:
            errors.append(f"private reference {stage_hostname!r} in {relative}")

    # These test-only reads cross the intended public CLI repository root and
    # must be replaced by a pinned public fixture or dependency before split.
    cross_repo_read = re.compile(r'["\'](?:\.\./){2,}(?:api|packages?)/')
    for path in (ROOT / "src").rglob("*.ts"):
        text = path.read_text(encoding="utf-8")
        if cross_repo_read.search(text):
            errors.append(f"inaccessible cross-repository test/source dependency in {path.relative_to(ROOT)}")


def check_history(errors: list[str]) -> None:
    top = git("rev-parse", "--show-toplevel")
    if top.returncode != 0:
        errors.append("public repository must be a Git worktree")
        return
    if Path(top.stdout.strip()).resolve() != ROOT.resolve():
        errors.append("run this check only after packages/cli becomes the public repository root")
        return

    shallow = git("rev-parse", "--is-shallow-repository")
    if shallow.returncode != 0 or shallow.stdout.strip() != "false":
        errors.append("full-history checks require a non-shallow checkout")

    names = git("log", "--all", "--format=", "--name-only")
    if names.returncode != 0:
        errors.append(f"cannot inspect Git history paths: {names.stderr.strip()}")
        return
    prohibited = re.compile(
        r"(^|/)(?:HANDOFF\.md|SPLIT_HANDOFF\.md|FABLE_REVIEW\.md|\.test"
        r"runs|\.codex-"
        r"tmp)(?:$|/)"
    )
    leaked_paths = sorted({line for line in names.stdout.splitlines() if prohibited.search(line)})
    if leaked_paths:
        errors.append("internal evidence exists in Git history: " + ", ".join(leaked_paths[:5]))

    forbidden_history = (
        "github.com/telemetry" + "OS/screenrig",
        "git@github.com:telemetry" + "OS/screenrig",
        "/home/" + "gersham/",
        ".codex-" + "tmp",
        ".test" + "runs/",
    )
    for fragment in forbidden_history:
        patches = git("log", "--all", "-G", fragment, "--format=%H")
        if patches.returncode != 0:
            errors.append(f"cannot inspect Git history content: {patches.stderr.strip()}")
            break
        if patches.stdout.strip():
            errors.append(f"private reference {fragment!r} exists in Git history")


def main() -> int:
    errors: list[str] = []
    check_metadata(errors)
    check_public_tree(errors)
    check_history(errors)
    if errors:
        print("public CLI repository check failed:", file=sys.stderr)
        for error in errors:
            print(f"  {error}", file=sys.stderr)
        return 1
    print("public CLI repository check passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
