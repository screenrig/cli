# Releasing the screenRIG CLI

The public npm package is `screenrig`. Every green commit on `main` publishes
as the CalVer its `main` job tags: `ci.yml` calls
`.github/workflows/npm-release.yml` once the source, secret-scan and
three-platform install gates pass. That is the only publication path; never
publish from a laptop. A tag pushed with the workflow token starts no workflow,
so publishing runs inside the tagging run rather than on a tag push.

The publish step authenticates with the repository Actions secret
`NPM_PUBLISH_TOKEN`, a granular npm token with publish rights on `screenrig`;
npm generates provenance from the job's OIDC identity. The workflow pins npm
11.21.3.

## Versioning

Distributed artifacts use CalVer `YY.MM.SERIAL` (UTC); the tag is `vYY.MM.N`.
SERIAL starts at 1 each UTC month. Untagged trees use `YY.MM.0-dev`, which is
never published. The committed `package.json` stays `0.1.0`: the `main` job tags
HEAD after tests pass and stamps the CalVer into the packed artifact; rebuilding
the same SHA reuses the tag, and a failed job does not tag.

## Procedure

1. Merge the reviewed commit to `main`. The `main` job tags `vYY.MM.N` and uploads
   the stamped `screenrig-cli.tgz`.
2. The `npm` job then publishes `screenrig@YY.MM.N`. A rerun of the same commit
   reuses its tag and skips a version npm already has.
3. The Linux, macOS and Windows clean-install jobs must pass: each installs the
   exact registry version on Node 22.23.4 and runs `screenrig --json version`
   and `screenrig --json help playlist validate`.
4. The last job creates the tag's GitHub release when it has none and attaches
   the archive and its SHA-256 file.
5. Confirm the npm page shows provenance before announcing.

To publish a tag by hand (a failed publish, or a tag from before automatic
publishing), run the same workflow on an existing tag:

```sh
gh workflow run npm-release.yml -R screenrig/cli -f version=YY.MM.N
```

It runs every job above, and skips the publish when npm already has that
version.

npm versions are immutable: never move a tag or replace a published version, and
never verify against a mutable `latest`. The archive is what the plugin bundles
(`AGENTS.md` describes its contents).
