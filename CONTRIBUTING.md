# Contributing

## Development

Use Node.js 20 or newer.

```bash
npm test
npm run check
npm run pack:dry-run
```

Keep detectors deterministic. An analysis result must identify the concrete repository evidence that produced it, and it must distinguish facts from recommendations. Do not add behavior that executes source code from the inspected repository.

Recipe contract changes require updating `schema/installermarker.schema.json` and adding a compatibility test. Existing schema versions must remain readable or receive an explicit migration path.

`src/pack-collect.cjs` is a standalone copy of the artifact collection rules in `src/build.js`, because build runners do not install InstallerMarker. It adds the checks the remote macOS build relies on: architecture labels in file names and the `*-unpacked` directories it must skip. Change both when those rules change.

`publish` is the only command with external side effects. Keep it behind `--yes`, keep drafts the default, and verify uploads against the local SHA-256 before anything becomes public.

## Pull requests

Use a focused change, include tests for new detection behavior, and update documentation when a supported project family or target policy changes. Maintainers should require CI before merge and use squash merges with conventional commit subjects.

## Releases

Use semantic versions and create annotated version tags. The release workflow attaches the packed CLI artifact to GitHub Releases. Publishing to npm is only performed when `NPM_TOKEN` has been configured and the workflow has explicit approval.