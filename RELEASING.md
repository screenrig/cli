# Releasing the screenRIG CLI

The public npm package is `screenrig`. Publishing a stable GitHub release in
[`screenrig/cli`](https://github.com/screenrig/cli) on an existing tag
publishes it, through `.github/workflows/npm-release.yml`; the same workflow
publishes an existing tag by hand. That workflow is the only publication path;
never publish from a laptop or the ordinary `main` workflow.

The publish step authenticates with the repository Actions secret
`NPM_PUBLISH_TOKEN`, a granular npm token with publish rights on `screenrig`;
npm generates provenance from the job's OIDC identity. Build and release jobs use the npm bundled with Node.js 26. The clean-install
checks still run on the oldest supported consumer runtime.

## Versioning

Distributed artifacts use CalVer `YY.MM.SERIAL` (UTC); the tag is `vYY.MM.N`.
SERIAL starts at 1 each UTC month. Untagged trees use `YY.MM.0-dev`, which is
never published. The committed `package.json` stays `0.1.0`: the `main` job tags
HEAD after tests pass and stamps the CalVer into the packed artifact; rebuilding
the same SHA reuses the tag, and a failed job does not tag.

## Procedure

1. Merge the reviewed commit to `main`. The `main` job tags `vYY.MM.N` and uploads
   the stamped `screenrig-cli.tgz`. Tagging does not publish.
2. To publish to npm, publish a non-prerelease GitHub release on that existing
   tag. Do not retag. `npm-release.yml` rejects any other tag shape and skips
   a version npm already has.
3. npm stages the version until a maintainer of `screenrig` approves it on
   npmjs.com; the package shows a `0.0.0-stage` placeholder until then. The
   `live` job waits up to ten minutes for the approval and then for the
   tarball, which downloads a few minutes after the version is listed. After
   a longer wait, approve it and rerun the failed jobs: the publish is not
   repeated.
4. The Linux, macOS and Windows clean-install jobs must pass: each installs the
   exact registry version on Node 22.24.0 and runs `screenrig --json version`
   and `screenrig --json help playlist validate`.
5. The last job attaches the archive and its SHA-256 file to the release.
6. Confirm the npm page shows provenance before announcing.

To publish a tag by hand (a failed publish, or a tag without a release), run
the workflow on an existing tag. It runs every job above and creates the tag's
GitHub release when it has none:

```sh
gh workflow run npm-release.yml -R screenrig/cli -f version=YY.MM.N
```

npm versions are immutable: never move a tag or replace a published version, and
never verify against a mutable `latest`. The archive is what the plugin bundles
(`AGENTS.md` describes its contents).
