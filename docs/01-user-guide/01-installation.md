# Installation

docs-hub runs as one Docker container. It listens on port `3000` inside the container; the examples publish it on `localhost:3200`.

## With Docker Compose

1. Make a folder for docs-hub with a `data/` folder in it.
2. Create `data/projects.json` with the repositories to serve (see [Adding projects](02-adding-projects.md)).
3. Create `compose.yaml`:

   ```yaml
   services:
     docs:
       image: ghcr.io/katalysatorn-ai/docs-hub:latest
       restart: unless-stopped
       user: 1000:1000          # a host user that owns ./data
       read_only: true
       tmpfs: [/tmp]
       cap_drop: [ALL]
       security_opt: [no-new-privileges:true]
       env_file: .env
       environment:
         - PORT=3000
         - DATA_DIR=/data
       volumes:
         - ./data:/data
       ports:
         - 3200:3000
   ```

4. Create `.env` with the options you need (see below). At least set `API_TOKEN` (`openssl rand -hex 32`) so you can trigger syncs.
5. Start it with `docker compose up -d` and open `http://localhost:3200`.
6. To serve it to other people, put an HTTPS reverse proxy in front of `localhost:3200`, for example at `https://docs.example.com`.

Without Compose:

```bash
docker run -d -p 3200:3000 -v ./data:/data -e API_TOKEN=... -e GIT_TOKEN=... ghcr.io/katalysatorn-ai/docs-hub:latest
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `API_TOKEN` | *(empty)* | Needed for `POST /api/sync`, as `Authorization: Bearer <token>` or as the secret of a GitHub webhook. Also reads private projects. If it is unset, docs-hub syncs only at start and on its timer. |
| `GIT_TOKEN` | *(empty)* | Read-only token for private repositories (GitHub fine-grained token with **Contents: read**). Sent only to `GIT_TOKEN_HOST`, never stored in the clones |
| `GIT_TOKEN_<NAME>` | *(none)* | More tokens, picked per project with `"token": "<name>"` in `projects.json` (see [Several tokens](02-adding-projects.md#several-tokens)) |
| `GIT_TOKEN_HOST` | `github.com` | The only host the git tokens are sent to |
| `WEBHOOK_TOKEN` | *(empty)* | GitHub token with **Webhooks: read and write** on your repositories. When a signed-in user adds a GitHub repository, docs-hub also adds its sync webhook (needs `API_TOKEN` and `PUBLIC_URL`). Unset: add the webhook by hand |
| `SYNC_INTERVAL_MIN` | `15` | Fetch every repository this often, as a fallback for missed sync calls. `0` turns the timer off |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `PUBLIC_URL`, `SESSION_SECRET`, `OIDC_ALLOWED_USERS` | *(empty)* | Sign-in with OpenID Connect, so readers can see private projects. See [Private projects and sign-in](04-private-projects.md) |

## Data

`data/` holds `projects.json` and the bare clones of the repositories (`data/repos/`). The clones can be rebuilt from the repositories at any time, so only `projects.json` needs a backup.

## Image tags

Images are published to `ghcr.io/katalysatorn-ai/docs-hub` for amd64 and arm64.

| Tag | Points to |
|---|---|
| `latest` | Newest build of `main` |
| `sha-<short>` | One exact commit |
| `1.2.3`, `1.2` | Release tags `v1.2.3` |

## Updating

```bash
docker compose pull && docker compose up -d
```

To update automatically, use an updater that follows container labels: `compose.yaml` labels the container `autoupdate.enable=true` (set `DOCS_AUTOUPDATE=false` in `.env` to turn that off).
