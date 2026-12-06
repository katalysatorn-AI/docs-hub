# docs-hub

[![Caveman](https://img.shields.io/badge/written_with-caveman-orange?style=flat-square)](https://github.com/JuliusBrussee/caveman)

Self-hosted, live-reloading markdown documentation server for multiple projects.

- UI: http://localhost:3200
- Docs live in `./data/<project>/**/*.md`. Edits appear in the browser right away, with no restart.
- Full usage, including the HTTP API and agent conventions: [`data/docs-hub/README.md`](data/docs-hub/README.md), which you can also read in the UI.

## Image

Every push to `main` that changes `app/` builds and publishes a multi-arch image (amd64, arm64) to
`ghcr.io/katalysatorn/docs-hub`. The workflow is `.github/workflows/docker.yml`.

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

`scripts/auto-update.sh` pulls the image and recreates the container only when the image changed.
Cron runs it every 2 minutes on this host, so a push to `main` is live a few minutes after the build finishes:

```cron
*/2 * * * * /opt/stacks/docs/scripts/auto-update.sh >/dev/null 2>&1
```

Updates and pull failures are logged to `~/.local/state/docs-hub-update.log`.
A local `--build` is replaced by the published image at the next run; to keep it, comment out the cron line.

Without the compose file:

```bash
docker run -d -p 3200:3000 -v ./data:/docs -e API_TOKEN=... ghcr.io/katalysatorn/docs-hub:latest
```

Options (set in `.env`):

| Variable | Default | Purpose |
|---|---|---|
| `API_TOKEN` | *(empty)* | Required for API writes (`PUT`/`DELETE`) as `Authorization: Bearer <token>`. If it is unset, the API is read-only. The web UI is always read-only. |
| `HISTORY` | `1` | Keep every version of each page in `data/.history/`. Set to `0` to turn history off |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `PUBLIC_URL`, `SESSION_SECRET`, `OIDC_ALLOWED_USERS` | *(empty)* | Sign-in with OpenID Connect, so readers can see private projects. See [Private projects](data/docs-hub/README.md#private-projects) |
| `POLL_INTERVAL_MS` | `0` | Poll for changes instead of using inotify. Only needed for mounts without inotify, such as `/mnt/c/...` on WSL |

Projects with `private: true` in their `README.md` frontmatter are only shown to signed-in readers and API-token holders.

Run the tests with `cd app && npm test` (Node 22).

Only `app/` is code. Content in `data/` is mounted, never baked into the image.

## License

docs-hub is source-available under the [Katalysatorn Noncommercial License 1.0.0](LICENSE.md).

- **Free:** personal use, hobby projects, study and research, and use by charities, schools and other educational institutions, and public research organizations.
- **Needs a paid license:** any commercial use, including use by or for a business, and any use by government bodies or agencies.

For commercial or government licensing, email me@katalysatorn.xyz.
