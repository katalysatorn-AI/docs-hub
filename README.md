# docs-hub

[![Caveman](https://img.shields.io/badge/written_with-caveman-orange?style=flat-square)](https://github.com/JuliusBrussee/caveman)

Self-hosted markdown documentation server for multiple projects. Each project keeps its docs in its own git repository under `docs/`; docs-hub serves only those files, with history and release views from git.

- UI: http://localhost:3200
- Projects to serve: `./data/projects.json` (see [`projects.example.json`](projects.example.json)).
- Full documentation in [`docs/`](docs/README.md), which you can also read in the UI: a user guide (`docs/01-user-guide/`: install, add projects, write docs, private projects) and a developer guide (`docs/02-developer-guide/`: architecture, API, development).

## Image

Every push to `main` that changes `app/` builds and publishes a multi-arch image (amd64, arm64) to
`ghcr.io/katalysatorn-ai/docs-hub`. The workflow is `.github/workflows/docker.yml`.

| Tag | Points to |
|---|---|
| `latest` | Newest build of `main` |
| `sha-<short>` | One exact commit |
| `1.2.3`, `1.2` | Release tags `v1.2.3` |

```bash
docker compose pull && docker compose up -d   # update to the latest published image
docker compose up -d --build                  # or build locally from app/
docker compose logs -f                        # logs
```

### Auto-update

The container is labelled `autoupdate.enable=true`, for a label-based updater that pulls the image tag every few minutes and recreates the container when it changed.
So a push to `main` is live a few minutes after the build finishes.
Set `DOCS_AUTOUPDATE=false` in `.env` to turn that off, for example for a local `--build`, which the updater would otherwise replace with the published image.

Without the compose file:

```bash
docker run -d -p 3200:3000 -v ./data:/data -e API_TOKEN=... -e GIT_TOKEN=... ghcr.io/katalysatorn-ai/docs-hub:latest
```

Options (set in `.env`):

| Variable | Default | Purpose |
|---|---|---|
| `API_TOKEN` | *(empty)* | Needed for `POST /api/sync`, as `Authorization: Bearer <token>` or as the secret of a GitHub webhook. Also reads private projects. If it is unset, docs-hub syncs only at start and on its timer. |
| `GIT_TOKEN` | *(empty)* | Read-only token for private repositories (GitHub fine-grained token with **Contents: read**). Sent only to `GIT_TOKEN_HOST`, never stored in the clones |
| `GIT_TOKEN_<NAME>` | *(none)* | More tokens, picked per project with `"token": "<name>"` in `projects.json` (see [Adding projects](docs/01-user-guide/02-adding-projects.md#several-tokens)) |
| `GIT_TOKEN_HOST` | `github.com` | The only host the git tokens are sent to |
| `WEBHOOK_TOKEN` | *(empty)* | GitHub token with **Webhooks: read and write** on your repositories. When a signed-in user adds a GitHub repository, docs-hub also adds its sync webhook (needs `API_TOKEN` and `PUBLIC_URL`). Unset: add the webhook by hand |
| `SYNC_INTERVAL_MIN` | `15` | Fetch every repository this often, as a fallback for missed sync calls. `0` turns the timer off |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `PUBLIC_URL`, `SESSION_SECRET`, `OIDC_ALLOWED_USERS` | *(empty)* | Sign-in with OpenID Connect, so readers can see private projects. See [Private projects and sign-in](docs/01-user-guide/04-private-projects.md) |

A project is private when its GitHub repository is private (or when marked `"private": true` in `projects.json`, or `private: true` in its `docs/README.md` frontmatter). Private projects are only shown to signed-in readers and API-token holders.

Only `app/` is code. `data/` holds `projects.json` and the bare clones (`data/repos/`); it is mounted, never baked into the image.

## Tests

```bash
cd app && npm ci && npm test   # needs git on PATH
```

## License

docs-hub is source-available under the [Katalysatorn Noncommercial License 1.0.0](LICENSE.md).

- **Free:** personal use, hobby projects, study and research, and use by charities, schools and other educational institutions, and public research organizations.
- **Needs a paid license:** any commercial use, including use by or for a business, and any use by government bodies or agencies.

For commercial or government licensing, email me@katalysatorn.xyz.
