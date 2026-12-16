# Release Tag Flow

## Preconditions
- Git repository initialized and connected to GitHub.
- `main` branch green in CI.
- npm trusted publishing configured once for the package (see
  [Automatic npm publication](#automatic-npm-publication)). Pushing a
  version tag is the authorization to publish.

## Steps
1. Update `CHANGELOG.md` and `package.json` version.
2. Commit release changes.
3. Run the gate from a clean checkout of the release commit, never from the
   shared working tree:
   - `git worktree add --detach ../aioson-release <sha>` (a short sibling path;
     Windows `MAX_PATH` breaks deeper ones)
   - `cd ../aioson-release && npm ci && npm run verify:release`
   - During development only, `npm run verify:release:quick` in the working
     tree runs the non-test package, dependency, audit, and Git-boundary checks.
   The worktree exists because `npm pack` and the untracked-files check read
   the working tree, not the commit: uncommitted edits from another session
   would either trip the gate or ship inside the tarball.
4. Create tag:
   - `git tag vX.Y.Z`
5. Push branch and tag:
   - `git push origin main --tags`
6. Watch the `Release` workflow and the `CI macOS` run the tag starts in
   GitHub Actions. `Release` runs the full gate (`validate`) and, only when it
   is green, publishes the tagged commit to npm (`publish`). macOS stays out
   of the per-push `CI` because hosted macOS runners often go unassigned; a
   run cancelled with "not acquired by Runner" is GitHub capacity — re-run it
   from the Actions tab.
7. Publish the GitHub release using `.github/release-notes-template.md`.
8. Remove the worktree: `git worktree remove ../aioson-release`. It holds no
   exclusive commits, so nothing is lost; `git worktree list` shows whether
   one is still attached.

A tag whose gate fails publishes nothing: fix, cut the next patch version and
tag again. Never move a tag that was already pushed.

## Automatic npm publication

The `publish` job of `.github/workflows/release.yml` uses npm trusted
publishing (OIDC): GitHub proves which repository and workflow is running, and
no npm token is stored anywhere. Before `npm publish` it runs
`scripts/release/npm-publish-plan.js`, which blocks when the tag does not name
the `package.json` version, when `package.json` `repository` does not name
this repository (npm checks provenance against it), or when npm is older than
11.5.1. A version already on npm is skipped, so a re-run is harmless. A
prerelease version (`1.2.0-beta.1`) is published under the `next` dist-tag,
never `latest`. A manual dispatch on a branch only validates; a dispatch on a
tag publishes that tag, but runs the workflow file stored in that tag.

One-time setup on npmjs.com, by a package owner:

1. Package → Settings → Trusted Publisher → GitHub Actions.
2. Organization or user `jaimevalasek`, repository `aioson`, workflow
   filename `release.yml` (the file name only), environment empty.
3. Under allowed actions, enable direct `npm publish` (a new configuration
   allows only `npm stage publish` by default).
4. A new configuration must complete its first publish within two days or it
   expires, so set it up shortly before pushing the next tag.
5. Optional, after the first automatic publish works: Settings → Publishing
   access → "Require two-factor authentication and disallow tokens". Trusted
   publishing keeps working, and a manual `npm publish` still works with 2FA.

Manual fallback: `npm publish --access public` from a clean checkout of the
tag still works for a package owner with 2FA.

## Verify publication
- `npm view @jaimevalasek/aioson version`
- `npx @jaimevalasek/aioson@latest info`

## What the release gate proves

`verify:release` (and `:quick`) first reads the repository's own CI verdict for
the branch being released: a red `CI` workflow blocks the gate — the "main green
in CI" precondition above used to be prose, and eight versions shipped on top of
a CI that had failed on every push since 2026-08-19. `--allow-red-ci` is the
conscious override for a failure that is understood and not in the release; an
unreachable GitHub API is recorded as `unknown` and never blocks, and inside
GitHub Actions the read is skipped.

It then rejects whitespace errors and untracked files under shipped
roots, runs the production dependency audit, validates the exact `npm pack`
inventory and local module closure, runs syntax/tests and the pre-publish smoke
chain, then installs the generated tarball in an isolated project and exercises
`init`, `setup:context`, `doctor`, and `mcp:init`.

`--allow-untracked` exists only for validating an in-progress working tree. It
must not be used for a release because an untracked runtime file cannot exist in
the tagged commit.
