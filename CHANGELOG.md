# Changelog

All notable changes to docs-hub, one section per release. Versions follow [Semantic Versioning](https://semver.org).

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
