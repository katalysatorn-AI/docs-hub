# Development

## Run locally

```bash
cd app && npm ci
DATA_DIR=../data PORT=3200 node server.js
```

Put a `projects.json` in `data/` first (see [Adding projects](../01-user-guide/02-adding-projects.md)). Git must be on `PATH`.

Or build and run the image: `docker compose up -d --build`.

## Tests

```bash
cd app && npm ci && npm test   # needs git on PATH
```

The tests create local git repositories in a temporary folder and run the server against them. Add or update tests in `app/test/` with every behaviour change.

## Image

Every push to `main` that changes `app/` builds and publishes a multi-arch image (amd64, arm64) to `ghcr.io/katalysatorn-ai/docs-hub` (`.github/workflows/docker.yml`): `latest`, `sha-<short>`, and `X.Y.Z` / `X.Y` for release tags.

## Releases

SemVer. Bump `app/package.json` and `app/package-lock.json` together in the pull request, then tag the merge commit `vX.Y.Z` and create a GitHub release.
