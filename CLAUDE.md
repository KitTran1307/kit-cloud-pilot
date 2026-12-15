@AGENTS.md

# Repo-only facts

- Public mirror: one commit per release, notes in CHANGELOG.md. Bump the version only through the release tooling
  (`.claude-plugin/plugin.json` is the version file). A fix ships as a new version; never rewrite a released one.
- Edit `.private/release.json` checks only together with `scripts/check.mjs`, `package.json` and `ci.yml`.
