# Releasing the screenRIG CLI

Public CI builds one archive for the plugin, the GitHub Action and npm.
The only publisher is [npm-release.yml](.github/workflows/npm-release.yml).
It submits a staged package for a maintainer's 2FA approval. Never publish
from a laptop, move a release tag or replace a release asset.

## From source to a tag

1. Review the source, dependency lock and workflow changes before merging
   to protected `main`. The repository version stays `0.1.0`. A push selects
   the next UTC `YY.MM.SERIAL`, starting at 1 each month. A pull request or
   manual CI rehearsal uses `YY.MM.0-dev` and has no tag or publication step.
2. The read-only build runs the full gate, packages `screenrig-cli.tgz` once
   and installs it with an empty cache, offline. Runtime dependencies are
   bundled with their inventory and license notices. Review and refresh
   them in source and the lockfile, then rebuild through main.
3. Linux, macOS and Windows install the same archive on the supported
   Node 22 line. After the checks and secret scan pass, a separate hosted
   job checks the protected main tip and GitHub artifact. Its annotated
   `vYY.MM.N` tag records the run ID, artifact ID and archive SHA-256.
   A competing main push or tag allocation can invalidate a build.
   Use the latest successful run. Do not substitute another artifact.
4. Review the commit, the run summary and tag annotation together. For
   example, tag `v27.01.2` displays `27.01.2` in the CLI. npm uses the equivalent
   `screenrig@27.1.2` because SemVer numeric components omit leading zeroes.
   The compressed bytes stay identical on npm and the GitHub release.

## Publish an approved tag

Publish a stable GitHub release on the existing tag, or manually start
the npm workflow **on that same tag**. A dispatch from a branch fails.
For a manual run, substitute the actual CalVer in both places.

```sh
gh workflow run npm-release.yml -R screenrig/cli --ref vYY.MM.N -f version=YY.MM.N
```

The workflow checks the protected ref, main ancestry, source SHA, successful
main push run, still-available artifact, GitHub ZIP digest and tag digest
before approval. Tags from older workflows without this record and expired
artifacts cannot be promoted. Use a fresh reviewed main build. Check the
workflow revision on the tag before starting it.

1. Review the authorization summary and the protected `npm` environment
   request. Confirm the source, version and SHA-256 against the main run.
   The clean publisher uses the same preinstalled Node 26 and npm tool
   digest as the authorization job. If the images differ, review both and
   rerun on matching supported images.
2. The job stages the tarball with lifecycle scripts disabled and provenance
   required. The preferred [trusted publisher](https://docs.npmjs.com/trusted-publishers/)
   is `screenrig/cli`, workflow `npm-release.yml`, environment `npm`, with
   permission only to stage. During migration the optional
   `NPM_PUBLISH_TOKEN` is scoped to the submission step. Restrict it to
   staging `screenrig` and retire it after validating trusted publishing.
   Restrict environment access to reviewed release tags and reviewers.
3. On npmjs.com, inspect **Staged Packages**, compare the package, version
   and tarball digest to the reviewed record, then approve with 2FA.
   If the ten-minute wait expires, approve and rerun the failed jobs.
   An already public version must have the identical integrity value.
4. Verify registry bytes, SHA-512 integrity, provenance source, signatures
   and clean installs on all three platforms. A separate protected job
   attaches the original archive and checksum, creating the GitHub release
   when needed. It reads both back and fails on any mismatch.
5. For the plugin and Action refresh, compare the same SHA-256 and CLI
   commit with the plugin component lock, both generated plugin payloads
   and the Action's release record. Verify the marketplace version and
   published Action revision separately before announcing availability.
