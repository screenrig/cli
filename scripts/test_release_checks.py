#!/usr/bin/env python3
"""Offline archive, provenance and workflow boundary tests."""

import base64
import copy
import hashlib
import io
import json
import os
import re
import subprocess
import tarfile
import tempfile
import textwrap
import unittest
import zipfile
from pathlib import Path

import release_checks as checks

ROOT = Path(__file__).resolve().parents[1]
SOURCE = "a" * 40
OBJECT = "b" * 40
VERSION = "27.01.2"


def archive(update=None, extra=None):
    source = json.loads((ROOT / "package.json").read_text())
    package = {key: source[key] for key in checks.FIELDS if key in source}
    package.update(version="27.1.2", screenrigBundledDependencies={"example": "^1"})
    package.update(update or {})
    files = dict.fromkeys(sorted(checks.FIXED), b"unit test")
    files["package.json"] = json.dumps(package).encode()
    files["runtime-dependencies.lock.json"] = json.dumps({
        "schema": "screenrig.cli-runtime-dependencies/v1", "packages": [{"name": "example", "version": "1.0.0"}]
    }).encode()
    files["THIRD_PARTY_NOTICES"] = b"example@1.0.0 (MIT)"
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.USTAR_FORMAT) as tar:
        for name, data in files.items():
            info = tarfile.TarInfo("package/" + name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        if extra:
            tar.addfile(extra)
    return buf.getvalue()


def digest(data):
    return hashlib.sha256(data).hexdigest()


class ArchiveTests(unittest.TestCase):
    def test_versions(self):
        for month in range(1, 13):
            self.assertEqual(checks.npm_version(f"27.{month:02}.11"), f"27.{month}.11")
        for bad in ("27.1.2", "27.01.0", "27.12.02", "27.13.3", "27.01.3\n"):
            with self.assertRaises(ValueError):
                checks.npm_version(bad)

    def test_install_and_publish_policy(self):
        data = archive()
        checks.check_archive(data, VERSION, digest(data))
        with self.assertRaises(ValueError):
            checks.check_archive(data, VERSION, "c" * 64)
        for update in ({"name": "other"}, {"version": "27.01.2"}, {"version": "27.1.1"},
                       {"scripts": {"preinstall": "false"}}, {"publishConfig": {"access": "restricted"}},
                       {"dependencies": {"example": "*"}}, {"peerDependencies": {}},
                       {"bin": {"screenrig": "other.js"}}, {"repository": {}},
                       {"screenrigBundledDependencies": {"missing": "*"}}):
            data = archive(update)
            with self.subTest(update=update), self.assertRaises(ValueError):
                checks.check_archive(data, VERSION, digest(data))

    def test_unsafe_or_ambiguous_entry(self):
        link = tarfile.TarInfo("package/dist/other.js")
        link.type = tarfile.SYMTYPE
        link.linkname = "bin.js"
        for info in (link, tarfile.TarInfo("package/package.json"), tarfile.TarInfo("package/.npmrc"),
                     tarfile.TarInfo("package/../outside")):
            data = archive(extra=info)
            with self.assertRaises(ValueError):
                checks.check_archive(data, VERSION, digest(data))

    def test_unexpected_zip_member(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "artifact.zip"
            with zipfile.ZipFile(path, "w") as artifact:
                artifact.writestr(checks.FILE, b"data")
                artifact.writestr(".npmrc", b"")
            with self.assertRaises(ValueError):
                checks.from_zip(path, digest(path.read_bytes()))

    def test_registry_binds_workflow_and_tarball(self):
        data = archive()
        sha512 = hashlib.sha512(data)
        sri = "sha512-" + base64.b64encode(sha512.digest()).decode()
        metadata = {"name": "screenrig", "version": "27.1.2", "dist": {
            "integrity": sri, "signatures": [True],
            "tarball": checks.REGISTRY + "/screenrig/-/screenrig-27.1.2.tgz",
            "attestations": {"provenance": {"predicateType": checks.PREDICATE},
                             "url": checks.REGISTRY + "/-/npm/v1/attestations/screenrig@27.1.2"}}}
        ref = "refs/tags/v" + VERSION
        statement = {"_type": "https://in-toto.io/Statement/v1", "predicateType": checks.PREDICATE, "subject": [
            {"name": "pkg:npm/screenrig@27.1.2", "digest": {"sha512": sha512.hexdigest()}}],
            "predicate": {
                "runDetails": {
                    "builder": {"id": "https://github.com/actions/runner/github-hosted"},
                    "metadata": {"invocationId": checks.REPOSITORY + "/actions/runs/123/attempts/1"}},
                "buildDefinition": {
                "buildType": "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
                "internalParameters": {"github": {"event_name": "workflow_dispatch"}},
                "externalParameters": {"workflow": {"repository": checks.REPOSITORY, "ref": ref,
                                                     "path": ".github/workflows/npm-release.yml"}},
                "resolvedDependencies": [{"uri": "git+" + checks.REPOSITORY + "@" + ref,
                                          "digest": {"gitCommit": SOURCE}}]}}}

        def validate(document, body, source):
            payload = base64.b64encode(json.dumps(body).encode()).decode()
            records = {"attestations": [{"bundle": {"dsseEnvelope": {"payload": payload}}}]}
            return checks.check_registry(document, data, records, VERSION, source, digest(data))

        self.assertEqual(validate(metadata, statement, SOURCE), sri)
        with self.assertRaises(ValueError):
            validate(metadata, statement, OBJECT)
        for field, value in (("integrity", ""), ("signatures", []), ("tarball", checks.REGISTRY + "/other")):
            changed = copy.deepcopy(metadata)
            changed["dist"][field] = value
            with self.assertRaises(ValueError):
                validate(changed, statement, SOURCE)
        for field, value in (("path", "ci.yml"), ("ref", "refs/heads/main"), ("repository", "other")):
            changed = copy.deepcopy(statement)
            changed["predicate"]["buildDefinition"]["externalParameters"]["workflow"][field] = value
            with self.assertRaises(ValueError):
                validate(metadata, changed, SOURCE)
        changed = copy.deepcopy(statement)
        changed["predicate"]["runDetails"]["builder"]["id"] = "self-hosted"
        with self.assertRaises(ValueError):
            validate(metadata, changed, SOURCE)
        changed = copy.deepcopy(statement)
        changed["predicate"]["buildDefinition"]["internalParameters"]["github"]["event_name"] = "pull_request"
        with self.assertRaises(ValueError):
            validate(metadata, changed, SOURCE)
        with self.assertRaises(ValueError):
            validate(dict(metadata, gitHead=OBJECT), statement, SOURCE)
        statement["subject"][0]["digest"]["sha512"] = "00"
        with self.assertRaises(ValueError):
            validate(metadata, statement, SOURCE)


def step(file, marker):
    workflow = (ROOT / ".github/workflows" / file).read_text()
    blocks = re.findall(r"^        run: \|\n((?:          .*\n)+)", workflow, re.MULTILINE)
    [script] = [textwrap.dedent(block) for block in blocks if marker in block]
    return script


class SourceTests(unittest.TestCase):
    """Run the actual independent policy with synthetic API responses, never a publisher."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        self.sha = digest(b"candidate")
        self.zip = self.work / "candidate.zip"
        with zipfile.ZipFile(self.zip, "w") as zipped:
            zipped.writestr(checks.FILE, b"candidate")
        self.zip_sha = digest(self.zip.read_bytes())
        self.env = dict(PATH=os.environ["PATH"], GITHUB_SHA=SOURCE, REQUESTED="v" + VERSION, PROTECTED="true",
                        WORKFLOW_SHA=SOURCE, GITHUB_REF="refs/tags/v" + VERSION, GITHUB_REF_NAME="v" + VERSION,
                        GITHUB_OUTPUT=str(self.work / "output"), GITHUB_STEP_SUMMARY=str(self.work / "summary"))
        self.api = {
            "main": {"protected": True, "commit": {"sha": SOURCE}},
            "compare": {"merge_base_commit": {"sha": SOURCE}, "status": "ahead"},
            "ref": OBJECT,
            "tag": {"tag": "v" + VERSION, "object": {"type": "commit", "sha": SOURCE},
                    "message": json.dumps({"run": "22", "artifact": "33", "sha256": self.sha})},
            "run": {"path": ".github/workflows/ci.yml", "event": "push", "head_branch": "main",
                    "head_repository": {"full_name": "screenrig/cli"}, "head_sha": SOURCE,
                    "status": "completed", "conclusion": "success"},
            "artifact": {"name": "screenrig-cli", "expired": False, "size_in_bytes": self.zip.stat().st_size,
                         "workflow_run": {"id": 22, "head_sha": SOURCE, "head_branch": "main"},
                         "digest": "sha256:" + self.zip_sha},
        }

    def invoke(self, marker, env=None, api=None, file="npm-release.yml"):
        for name, data in (api or self.api).items():
            (self.work / name).write_text(data if isinstance(data, str) else json.dumps(data))
        stub = r'''
date() { echo 27.01; }
git() { [[ "$*" == "ls-remote --tags https://github.com/screenrig/cli.git" ]] && cat refs; }
curl() { echo "$STATUS"; }
gh() {
  if [[ "$1" == release ]]; then
    case "$2" in
      view) [[ -f published ]] && cat catalog ;;
      create) [[ "$4" == --verify-tag ]] && touch published ;;
      upload) [[ ! -e "assets/$4" ]] && cp "$4" "assets/$4" ;;
      download) cat "assets/$5" ;;
      *) return 90 ;;
    esac
    return
  fi
  case "$2" in
    */git/tags) printf '%s\n' "$@" > created; cat ref ;;
    */git/refs) printf '%s\n' "$@" > referenced ;;
    */branches/main) cat main ;;
    */compare/*) cat compare ;;
    */git/ref/tags/v27.01.2) cat ref ;;
    */git/tags/*) cat tag ;;
    */actions/runs/22) cat run ;;
    */actions/artifacts/33) cat artifact ;;
    */actions/artifacts/33/zip) cat candidate.zip ;;
    *) return 90 ;;
  esac
}
'''
        return subprocess.run(["bash", "-c", stub + step(file, marker)], cwd=self.work,
                              env={**self.env, **(env or {})}, text=True, capture_output=True)

    def test_main_selects_only_an_unambiguous_release(self):
        env = dict(GITHUB_REPOSITORY="screenrig/cli", GITHUB_EVENT_NAME="push", GITHUB_REF="refs/heads/main")
        prior = "c" * 40
        tag = f"{OBJECT}\trefs/tags/v27.01.1\n{prior}\trefs/tags/v27.01.1^{{}}\n"

        def plan(rows, **overrides):
            (self.work / "refs").write_text(rows)
            (self.work / "output").unlink(missing_ok=True)
            return self.invoke("serial = 0", {**env, **overrides}, file="ci.yml")

        self.assertEqual(plan(tag).returncode, 0)
        self.assertEqual((self.work / "output").read_text(), "existing=false\nversion=27.01.2\n")
        self.assertEqual(plan(tag.replace(prior, SOURCE)).returncode, 0)
        self.assertEqual((self.work / "output").read_text(), "existing=true\nversion=27.01.1\n")
        for rows in (f"{SOURCE}\trefs/tags/v27.01.1\n",
                     (tag + tag.replace("27.01.1", "27.01.2")).replace(prior, SOURCE)):
            self.assertNotEqual(plan(rows).returncode, 0)
        for overrides in ({"PROTECTED": "false"}, {"GITHUB_REF": "refs/heads/topic"}, {"WORKFLOW_SHA": OBJECT}):
            self.assertNotEqual(plan(tag, **overrides).returncode, 0)
        self.assertEqual(plan(tag, GITHUB_EVENT_NAME="workflow_dispatch").returncode, 0)
        self.assertEqual((self.work / "output").read_text(), "version=27.01.0-dev\n")

    def test_tag_binds_only_this_successful_build(self):
        env = dict(VERSION=VERSION, ARTIFACT="33", ZIP=self.zip_sha, SHA256=self.sha, EXISTING="false",
                   GITHUB_RUN_ID="22", RUNNER_NAME="fixture")
        created = self.work / "created"
        for fields in ({"GITHUB_RUN_ID": "99"}, {"SHA256": self.zip_sha}, {"ZIP": self.sha},
                       {"VERSION": "27.1.2"}, {"ARTIFACT": "34"}):
            self.assertNotEqual(self.invoke("tag=", {**env, **fields}, file="ci.yml").returncode, 0)
            self.assertFalse(created.exists())
        result = self.invoke("tag=", env, file="ci.yml")
        self.assertEqual(result.returncode, 0, result.stderr)
        args = created.read_text().splitlines()
        self.assertIn("tag=v" + VERSION, args)
        self.assertIn("object=" + SOURCE, args)
        [message] = [arg for arg in args if arg.startswith("message=")]
        self.assertEqual(json.loads(message.removeprefix("message=")),
                         {"run": "22", "artifact": "33", "sha256": self.sha})
        refs = (self.work / "referenced").read_text().splitlines()
        self.assertIn("ref=refs/tags/v" + VERSION, refs)
        self.assertIn("sha=" + OBJECT, refs)
        created.unlink()
        env["EXISTING"] = "true"
        self.assertEqual(self.invoke("tag=", env, file="ci.yml").returncode, 0)
        self.api["tag"]["message"] = json.dumps({"sha256": self.zip_sha})
        self.assertNotEqual(self.invoke("tag=", env, file="ci.yml").returncode, 0)
        self.assertFalse(created.exists())

    def test_preinstalled_runtime_is_required_and_fingerprinted(self):
        env = dict(RUNNER_NAME="fixture", RUNNER_TOOL_CACHE=str(self.work), ImageOS="linux", ImageVersion="1",
                   GITHUB_PATH=str(self.work / "path"))
        runtime = self.work / "node/26.15.0/x64"
        tools = runtime / "bin"
        tools.mkdir(parents=True)
        package = runtime / "lib/node_modules/npm"
        package.mkdir(parents=True)
        source = package / "index.js"
        source.write_text("initial")

        def identify(node, npm):
            for command, version in (("node", node), ("npm", npm)):
                path = tools / command
                path.write_text(f"#!/bin/sh\necho {version}\n")
                path.chmod(0o755)
            return self.invoke("RUNNER_TOOL_CACHE", env)

        self.assertNotEqual(identify("v26.14.0", "12.0.0").returncode, 0)
        self.assertNotEqual(identify("v26.15.0", "11.19.0").returncode, 0)
        for npm in ("11.20.0", "12.0.0"):
            result = identify("v26.15.0", npm)
            self.assertEqual(result.returncode, 0, result.stderr)
        source.write_text("changed")
        self.assertEqual(identify("v26.15.0", "12.0.0").returncode, 0)
        hashes = (self.work / "output").read_text().splitlines()
        self.assertEqual(len(set(hashes)), 3)
        self.assertTrue(all(re.fullmatch("runtime=[0-9a-f]{64}", line) for line in hashes))

    def test_registry_retries_only_identical_bytes(self):
        env = dict(VERSION="27.1.2", ACTUAL=self.sha, EXPECTED=self.sha, STATUS="404")
        (self.work / checks.FILE).write_bytes(b"candidate")
        self.assertEqual(self.invoke("missing=true", env).returncode, 0)
        self.assertEqual((self.work / "output").read_text(), "missing=true\n")
        (self.work / "output").unlink()
        for change in ({"ACTUAL": self.zip_sha}, {"STATUS": "500"}, {"STATUS": "401"}):
            self.assertNotEqual(self.invoke("missing=true", {**env, **change}).returncode, 0)
        env["STATUS"] = "200"
        for data, ok in ((b"candidate", True), (b"other", False)):
            sri = "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()
            self.api["metadata.json"] = {"name": "screenrig", "version": env["VERSION"], "dist": {"integrity": sri}}
            self.assertEqual(self.invoke("missing=true", env).returncode == 0, ok)
        self.assertFalse((self.work / "output").exists())

    def test_github_assets_are_reused_and_never_overwritten(self):
        remote = self.work / "assets"
        remote.mkdir()
        archive = self.work / checks.FILE
        archive.write_bytes(b"candidate")
        record = {"tagName": "v" + VERSION, "isDraft": False, "isPrerelease": False, "assets": []}
        self.api["catalog"] = record

        def attach():
            return self.invoke("gh release upload", dict(VERSION="27.1.2"))

        result = attach()
        self.assertEqual(result.returncode, 0, result.stderr)
        names = [checks.FILE, checks.FILE + ".sha256"]
        for name in names:
            self.assertEqual((remote / name).read_bytes(), (self.work / name).read_bytes())
        record["assets"] = [{"name": name} for name in names]
        self.assertEqual(attach().returncode, 0)
        record["isDraft"] = True
        self.assertNotEqual(attach().returncode, 0)
        record["isDraft"] = False
        (remote / checks.FILE).write_bytes(b"other")
        self.assertNotEqual(attach().returncode, 0)
        self.assertEqual((remote / checks.FILE).read_bytes(), b"other")

    def test_release_identity(self):
        result = self.invoke("npm_version=")
        self.assertEqual(result.returncode, 0, result.stderr)
        outputs = dict(line.split("=", 1) for line in (self.work / "output").read_text().splitlines())
        self.assertEqual(outputs, dict(version=VERSION, npm="27.1.2", tag_object=OBJECT, sha256=self.sha,
                                       artifact="33", zip=self.zip_sha))
        for env in ({"REQUESTED": "v27.01.0"}, {"REQUESTED": "v27.01.2\nbad=1"},
                    {"GITHUB_REF": "refs/heads/main"}, {"WORKFLOW_SHA": OBJECT}, {"PROTECTED": "false"}):
            with self.subTest(env=env):
                self.assertNotEqual(self.invoke("npm_version=", env).returncode, 0)
        for key, fields in [
            ("main", {"protected": False}), ("compare", {"merge_base_commit": {"sha": OBJECT}}),
            ("compare", {"status": "diverged"}), ("tag", {"object": {"type": "commit", "sha": OBJECT}}),
            ("tag", {"message": "v27.01.2"}), ("run", {"event": "pull_request"}),
            ("run", {"head_branch": "other"}), ("run", {"head_repository": {"full_name": "other/cli"}}),
            ("run", {"path": "other.yml"}), ("run", {"conclusion": "failure"}),
            ("artifact", {"expired": True}), ("artifact", {"digest": ""}),
            ("artifact", {"workflow_run": {"head_sha": SOURCE, "head_branch": "main", "id": 44}}),
        ]:
            api = copy.deepcopy(self.api)
            api[key].update(fields)
            with self.subTest(fields=fields):
                self.assertNotEqual(self.invoke("npm_version=", api=api).returncode, 0)

    def test_promotion_rechecks_both_digests_and_tag(self):
        env = dict(TAG_OBJECT=OBJECT, ARTIFACT="33", ZIP=self.zip_sha, SHA256=self.sha)
        result = self.invoke("unzip -p", env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.work / checks.FILE).read_bytes(), b"candidate")
        for field, bad in (("TAG_OBJECT", SOURCE), ("ZIP", self.sha), ("SHA256", self.zip_sha),
                           ("ARTIFACT", "34"), ("ARTIFACT", "../33")):
            with self.subTest(field=field):
                self.assertNotEqual(self.invoke("unzip -p", {**env, field: bad}).returncode, 0)


if __name__ == "__main__":
    unittest.main()
