# Changelog

All notable changes to docs-hub, one section per release. Versions follow [Semantic Versioning](https://semver.org).

## 2.3.1 (2026-12-30)

### Fixed
- Syncing no longer stops working after a while. Finished git processes piled up until the container reached its process limit (#17).

## 2.3.0 (2026-12-09)

### Added
- Several git tokens: a project can name its own token with `"token": "<name>"` in `projects.json`, read from `GIT_TOKEN_<NAME>`. This serves private repositories of more than one GitHub owner. Projects without it keep using `GIT_TOKEN`.
- A **Made by …** badge on the home page for projects with `"madeBy"` in `projects.json`, e.g. `"madeBy": "Claude"`. The project list API returns it as `madeBy`.

## 2.2.2 (2026-12-09)

### Changed
- The project moved to the `katalysatorn-AI` GitHub organization. Links and git remotes now point to `github.com/katalysatorn-AI/docs-hub`; the old URLs redirect. Images are now published as `ghcr.io/katalysatorn-ai/docs-hub`; switch your compose file to the new name. The old `ghcr.io/katalysatorn/docs-hub` images stay available but get no new releases.

## 2.2.1 (2026-12-07)

### Changed
- The container updates itself through the `autoupdate.enable=true` label instead of a cron script (#12).

## 2.2.0 (2026-12-07)

### Added
- Add repositories from the web page instead of editing `projects.json` by hand (#13).

### Changed
- The documentation is split into a user guide and a developer guide (#11).

## 2.1.0 (2026-12-06)

### Changed
- A project's privacy follows its GitHub repository: a private repo gives private docs. Set `"private"` only to override it (#10).

## 2.0.0 (2026-12-06)

### Changed
- **Breaking:** docs are now served from the `docs/` folder of each project's git repository, not written through the API. Page history and release views come from git commits and tags (#8).

### Added
- OpenID Connect sign-in and private projects (#6).

## 1.1.1 (2026-12-06)

### Changed
- Licensed under the shared Katalysatorn Noncommercial License (#5).

## 1.1.0 (2026-12-05)

### Added
- Page history, pinned to the source commit and version (#1).
- Browse the docs as they were for an older project release (#2).

### Changed
- The sidebar shows page titles instead of file names (#4).
