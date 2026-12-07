# Architecture

docs-hub is one Node.js process with no framework: `app/server.js` is the HTTP server, sync engine and renderer. The browser UI is a static single-page app. All content comes from git; docs-hub has no database and no write API.

## Code layout

Only `app/` is code. Everything else in the repository is configuration, docs or scripts.

| Path | Role |
|---|---|
| `app/server.js` | Config, git access, sync, in-memory index, rendering, search, router |
| `app/auth.js` | OpenID Connect sign-in (authorization code + PKCE), signed session cookies, JWT checks |
| `app/public/` | The web UI: `index.html`, `app.js`, `style.css` |
| `app/test/` | `node --test` suites: server, private projects, GitHub visibility, auth |
| `app/Dockerfile` | The image |
| `compose.yaml`, `.env.example`, `projects.example.json` | Example deployment |
| `scripts/auto-update.sh` | Pulls the image and recreates the container when it changed |
| `.github/workflows/docker.yml` | Builds and publishes the image |

`server.js` is split into sections with `// ---------- name ----------` comments: helpers, git, projects, pages, serving, live updates (SSE), router.

## Data folder

`DATA_DIR` (`/data` in the container) holds:

- `projects.json`: the projects to serve. Reread at every sync.
- `repos/<name>.git`: a bare clone of each project's repository.

## Sync

`syncAll()` rereads `projects.json`, then runs `syncProject()` for each project. Calls for one project run one at a time through a per-project promise queue.

1. Clone the repository bare (`--single-branch`) if it is missing. Cloning, not `init`, keeps the repo's object format (SHA-1 or SHA-256).
2. Ask GitHub whether the repository is private (`fetchVisibility()`).
3. Fetch the shown branch and all tags.
4. Rebuild the project's index (`loadIndex()`).
5. If the head moved, send the changed paths to browsers over server-sent events (`/api/events`), so open pages reload.

`POST /api/projects` (signed-in users) appends to `projects.json` under a lock (write to a temp file, then rename), syncs the new project, and takes it out again if the fetch fails.

Sync runs at start, every `SYNC_INTERVAL_MIN` minutes, and on `POST /api/sync` (API token or a signed GitHub webhook).

## Git access

All git calls go through `git()`. Git runs with no user or system config and never prompts. `GIT_TOKEN` is passed only per command, as an HTTP header for `GIT_TOKEN_HOST`, so it is never written into the clones.

## Index

`loadIndex()` keeps everything a project needs in memory:

- `files`: every allowed file under the docs folder at the branch head, with its blob id.
- `md`: the text of every markdown page.
- `tags`: release tags (`v1.2.3` or `1.2.3`) that are on the branch, oldest first, and `commitVersion`: the first release that contains each commit.
- `byPath` and `entries`: every change to a page under the docs folder, newest first, from `git log`. They drive page history and the **Changes** view.

Old revisions and release views (`?rev=`, `?version=`) read the file from git when asked, and cache trees per tag.

## Pages and rendering

- `buildTree()` builds the sidebar. `README.md` or `index.md` is a folder's landing page; titles come from frontmatter `title:` or the first `# Heading`; sorting is natural, so `01-` prefixes order pages.
- `renderDoc()` renders markdown with `marked` and `highlight.js`, then sanitizes the HTML with DOMPurify.
- Only the file types in `ALLOWED_EXT` are served, and only from the docs folder. Hidden files, symlinks and submodules are skipped.

## Privacy

`isPrivate()` decides per project: `"private": true` in `projects.json` or `private: true` in the docs README frontmatter makes it private; otherwise `"private": false` makes it public; otherwise it follows the GitHub repo's visibility. A GitHub project whose visibility is unknown counts as private (fails closed). `hiddenFrom()` answers `404` for private projects unless the request has the API token or a signed-in session, and private projects are left out of the project list, search and live updates.

## Web UI

`app/public/app.js` is a plain JavaScript single-page app. It calls the [HTTP API](02-api.md), routes on `/p/<project>/<page>`, shows history, diffs, the **Changes** view and the **Version** dropdown, and listens on `/api/events` for live reload.
