#!/usr/bin/env python3
"""Check data from the build and registry without importing the package."""

import argparse
import base64
import gzip
import hashlib
import io
import json
import re
import sys
import tarfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

FILE = "screenrig-cli.tgz"
REGISTRY = "https://registry.npmjs.org"
REPOSITORY = "https://github.com/screenrig/cli"
PREDICATE = "https://slsa.dev/provenance/v1"
MAX_ARCHIVE = 8 * 1024 * 1024
MAX_UNPACKED = 16 * 1024 * 1024
FIXED = {"LICENSE", "README.md", "SECURITY.md", "THIRD_PARTY_NOTICES", "runtime-dependencies.lock.json",
         "package.json", "dist/bin.js", "assets/screenrig.runtime.js", "assets/screenrig.d.ts",
         "assets/playlist-write-v2.schema.json"}
FIELDS = {"name", "version", "private", "description", "homepage", "repository", "bugs", "license", "type",
          "bin", "engines", "keywords", "screenrigBundledDependencies"}


def require(ok, detail):
    if not ok:
        raise ValueError(detail)


def unique(pairs):
    result = dict(pairs)
    require(len(pairs) == len(result), "duplicate JSON field")
    return result


def npm_version(calver):
    match = re.fullmatch(r"(\d{2})\.(0[1-9]|1[0-2])\.([1-9]\d*|0-dev)", calver, re.ASCII)
    require(match, "invalid CalVer")
    return f"{int(match[1])}.{int(match[2])}.{match[3]}"


def from_zip(path, digest):
    require(path.stat().st_size <= MAX_ARCHIVE and hashlib.sha256(path.read_bytes()).hexdigest() == digest,
            "artifact ZIP digest mismatch")
    with zipfile.ZipFile(path) as archive:
        require(archive.namelist() == [FILE] and archive.getinfo(FILE).file_size <= MAX_ARCHIVE,
                "unexpected artifact inventory")
        return archive.read(FILE)


def check_archive(data, calver, sha256):
    require(len(data) <= MAX_ARCHIVE and hashlib.sha256(data).hexdigest() == sha256, "archive digest mismatch")
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
        raw = stream.read(MAX_UNPACKED + 1)
    require(len(raw) <= MAX_UNPACKED, "archive exceeds unpacked size limit")
    files = {}
    directories = set()
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
        for member in archive:
            path = member.name
            require(not member.pax_headers and member.offset_data == member.offset + 512, "extended tar header")
            if member.isdir():
                require(path in {"package", "package/assets", "package/dist"} and path not in directories
                        and not member.size, "unexpected directory")
                directories.add(path)
                continue
            require(member.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and 0 <= member.size <= 256 * 1024,
                    "unsafe archive entry")
            name = path.removeprefix("package/")
            require(path == f"package/{name}" and name not in files and
                    (name in FIXED or re.fullmatch(r"dist/[A-Za-z0-9_-]+\.js", name)), "unexpected archive path")
            files[name] = archive.extractfile(member).read()
        require(not any(raw[archive.offset:]), "unexpected trailing archive data")
    require(FIXED.issubset(files), "incomplete bundle")
    package = json.loads(files["package.json"].decode(), object_pairs_hook=unique)
    require(set(package) == FIELDS and package["name"] == "screenrig" and package["version"] == npm_version(calver)
            and package["private"] is False and package["type"] == "module"
            and package["bin"] == {"screenrig": "dist/bin.js"}
            and package["repository"] == {"type": "git", "url": f"git+{REPOSITORY}.git"},
            "unexpected package identity, install dependencies or lifecycle configuration")
    ledger = json.loads(files["runtime-dependencies.lock.json"], object_pairs_hook=unique)
    require(ledger["schema"] == "screenrig.cli-runtime-dependencies/v1", "missing runtime inventory")
    packages = {entry["name"]: entry["version"] for entry in ledger["packages"]}
    declared = package["screenrigBundledDependencies"]
    require(isinstance(declared, dict) and declared and all(
        name in packages and f"{name}@{packages[name]} (".encode() in files["THIRD_PARTY_NOTICES"]
        for name in declared), "missing bundled dependency notice")


def check_registry(metadata, data, attestations, calver, source, sha256):
    version = npm_version(calver)
    check_archive(data, calver, sha256)
    digest = hashlib.sha512(data).digest()
    integrity = "sha512-" + base64.b64encode(digest).decode()
    dist = metadata["dist"]
    require(metadata["name"] == "screenrig" and metadata["version"] == version
            and metadata.get("gitHead", source) == source and dist["integrity"] == integrity
            and dist["tarball"] == f"{REGISTRY}/screenrig/-/screenrig-{version}.tgz"
            and dist["signatures"] and dist["attestations"]["provenance"]["predicateType"] == PREDICATE
            and dist["attestations"]["url"] == f"{REGISTRY}/-/npm/v1/attestations/screenrig@{version}",
            "registry identity, integrity or attestation metadata mismatch")
    # npm audit signatures in the consumer gate verifies the signatures.
    # Also bind the provenance to this repository, ref, workflow and tarball.
    statements = [json.loads(base64.b64decode(item["bundle"]["dsseEnvelope"]["payload"], validate=True),
                             object_pairs_hook=unique) for item in attestations["attestations"]]
    provenance = [item for item in statements if item["predicateType"] == PREDICATE]
    require(len(provenance) == 1 and provenance[0]["subject"] == [
        {"name": f"pkg:npm/screenrig@{version}", "digest": {"sha512": digest.hex()}}
    ], "unexpected provenance subject")
    predicate = provenance[0]["predicate"]
    definition = predicate["buildDefinition"]
    require(provenance[0]["_type"] == "https://in-toto.io/Statement/v1"
            and definition["buildType"] == "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1"
            and definition["internalParameters"]["github"]["event_name"] in ("workflow_dispatch", "release")
            and predicate["runDetails"]["builder"]["id"] == "https://github.com/actions/runner/github-hosted"
            and re.fullmatch(re.escape(REPOSITORY) + r"/actions/runs/[1-9][0-9]*/attempts/[1-9][0-9]*",
                             predicate["runDetails"]["metadata"]["invocationId"]),
            "unexpected provenance builder")
    ref = f"refs/tags/v{calver}"
    require(definition["externalParameters"]["workflow"] == {
        "repository": REPOSITORY, "path": ".github/workflows/npm-release.yml", "ref": ref
    } and definition["resolvedDependencies"] == [
        {"uri": f"git+{REPOSITORY}@{ref}", "digest": {"gitCommit": source}}
    ], "unexpected provenance source")
    return integrity


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("registry redirect refused")


def fetch(path):
    with urllib.request.build_opener(NoRedirects).open(REGISTRY + path, timeout=15) as response:
        data = response.read(MAX_ARCHIVE + 1)
        require(len(data) <= MAX_ARCHIVE, "oversized registry response")
        return data


def live(calver, source, sha256):
    version = npm_version(calver)
    require(not version.endswith("-dev") and re.fullmatch("[0-9a-f]{40}", source), "invalid release identity")
    while True:
        try:
            metadata = json.loads(fetch(f"/screenrig/{version}"), object_pairs_hook=unique)
            data = fetch(f"/screenrig/-/screenrig-{version}.tgz")
            attestations = json.loads(fetch(f"/-/npm/v1/attestations/screenrig@{version}"), object_pairs_hook=unique)
            return check_registry(metadata, data, attestations, calver, source, sha256)
        except urllib.error.HTTPError as error:
            if error.code != 404:
                raise
            print(f"Waiting for approval and registry propagation of screenrig@{version}", flush=True)
            time.sleep(20)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("calver")
    parser.add_argument("sha256")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--registry-source")
    source.add_argument("--zip-sha256")
    options = parser.parse_args()
    try:
        if options.registry_source:
            print("integrity=" + live(options.calver, options.registry_source, options.sha256))
        elif options.zip_sha256:
            candidate = from_zip(Path("artifact.zip"), options.zip_sha256)
            check_archive(candidate, options.calver, options.sha256)
            with Path(FILE).open("xb") as artifact:
                artifact.write(candidate)
        else:
            with Path(FILE).open("rb") as artifact:
                check_archive(artifact.read(MAX_ARCHIVE + 1), options.calver, options.sha256)
        print(f"Verified {FILE} for {options.calver} sha256:{options.sha256}")
    except (OSError, EOFError, ValueError, tarfile.TarError, zipfile.BadZipFile, KeyError, TypeError) as error:
        sys.exit(f"release check failed: {error}")
