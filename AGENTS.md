# AGENTS.md

kit-cloud-pilot is a Claude Code plugin with no runtime dependencies; this repo holds released versions only (see CONTRIBUTING.md).

- `npm ci` installs the only dev dependency. `npm run check` is the one gate (syntax, `bash -n`, core tests in `checks/`, plugin validate, plugin test).
- `npm run smoke` runs the real CLI in a throwaway hub/key dir (no network); it gates the release in CI and release.json.
- Release: `npm run ship` (dry run, main clone only); publishing is the KIT release tool's `publish --repo .`. Never tag by hand.
- `checks/` is protected: a change to a test or the smoke is its own commit with the reason. Never commit secrets or keys.
