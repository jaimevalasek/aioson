# Release Guide

## CI
- Workflow: `.github/workflows/ci.yml`
- Triggers: push to `main`, pull requests
- Steps: install, lint, test, and `npm run verify:release:quick`

## Release validation and publication
- Workflow: `.github/workflows/release.yml`
- Triggers: `v*` git tags or manual dispatch
- Behavior: runs the complete release-readiness gate, then, for a tag only,
  publishes that version to npm through trusted publishing (no stored token).
  The one-time npmjs.com setup is in `release-flow.md`.

## npm package name
The published package name is `@jaimevalasek/aioson`.

The unscoped name `aioson` was rejected by npm because it is considered too similar to an existing package, so releases should use the scoped package.

## Recommended release flow
1. Update `CHANGELOG.md`.
2. Bump version in `package.json`.
3. Run `npm run verify:release`.
4. Commit and push to `main`.
5. Create and push a tag like `v0.1.1` — pushing it authorizes publication.
6. Verify that the `Release` workflow is green and that
   `npm view @jaimevalasek/aioson version` shows the new version.

The full gate is implemented by
`scripts/testing/release-readiness.js`. It combines Git/package boundaries,
production dependency audit, tarball closure, the full CI suite, operational
smoke checks, and an isolated install exercise. The tag and release-label
workflows both call this same script so local and hosted release behavior cannot
drift.

## Templates
- Release notes template: `.github/release-notes-template.md`
- Extended release notes guide: `docs/en/release-notes-template.md`
- Tag flow checklist: `docs/en/release-flow.md`
