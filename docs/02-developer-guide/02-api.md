# HTTP API

All endpoints answer JSON unless noted. Private projects answer `404 Not found` unless the request is signed in or carries the API token (see [Private projects](../01-user-guide/04-private-projects.md)).

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/projects` | List projects (`version`: newest release tag, `commit`: branch head) |
| `GET` | `/api/tree?project=NAME` | Page tree of a project |
| `GET` | `/api/raw/<project>/<path>.md` | Raw markdown |
| `GET` | `/api/search?q=TEXT[&project=NAME]` | Full-text search |
| `GET` | `/api/page?path=<project>/<path>` | Rendered HTML + metadata (`commit`, `version`: the commit and release that last changed the page) |
| `GET` | `/api/history?path=<project>/<path>.md` | Every commit that changed a page, newest first |
| `GET` | `/api/history?project=NAME[&commit=SHA][&version=X]` | Recent page changes across a project, optionally only those in one commit or release |
| `GET` | `/api/raw/<project>/<path>.md?rev=SHA` | Raw markdown of the page at a commit from its history |
| `GET` | `/api/page?path=<project>/<path>.md&rev=SHA` | Rendered page at that commit |
| `GET` | `/api/versions?project=NAME` | Releases with doc changes, newest first |
| `GET` | `/api/page?path=<project>/<path>&version=1.0.0` | A page as it was in a release |
| `GET` | `/api/raw/<project>/<path>.md?version=1.0.0` | Raw markdown of a page in a release |
| `GET` | `/api/me` | Whether sign-in is configured, the signed-in user, and whether they may add projects (`canAdd`) |
| `POST` | `/api/projects` | Add a repository: JSON `{ "repo": "owner/name" or an https URL, "name"?, "branch"?, "dir"?, "github"? }`. Needs sign-in or `Authorization: Bearer <API_TOKEN>`. Fetches it before answering `201`; `409` if the name or repository+folder is taken, `502` if it cannot be fetched (nothing is kept). The answer's `webhook.status` is `created`, `exists`, `failed` or `manual` |
| `POST` | `/api/sync[?project=NAME]` | Fetch the repositories now. Needs `Authorization: Bearer <API_TOKEN>` or a GitHub webhook signed with it |

Also served:

| Path | What |
|---|---|
| `/healthz` | `{"ok": true}` for health checks |
| `/api/events` | Server-sent events: changed page paths after a sync, for live reload |
| `/files/<project>/<path>` | Images and PDFs from a project's docs folder |
| `/auth/login`, `/auth/callback`, `/auth/logout` | OpenID Connect sign-in |
