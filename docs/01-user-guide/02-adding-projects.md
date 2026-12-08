# Adding projects

## From the web page

Signed-in users (and API token holders) see **+ Add repository** on the home page. Give:

- **Repository**: `owner/name` for GitHub, or any `https://` clone URL.
- **Project name** (optional): defaults to the repository name.
- **Branch** (optional): defaults to the repository's default branch.
- **Docs folder** (optional): defaults to `docs`.

docs-hub fetches the repository right away and adds it to `projects.json`. If it cannot fetch it, nothing is added.
With `WEBHOOK_TOKEN` set, it also adds the sync webhook to the GitHub repository (see [Keeping docs in sync](#keeping-docs-in-sync)); otherwise the dialog says how to add it by hand.

## In projects.json

List the project in `projects.json` in the data folder (mounted at `/data` in the container):

```json
{
  "projects": [
    { "name": "my-project", "repo": "https://github.com/example/my-project.git" },
    { "name": "other", "repo": "https://github.com/example/other.git", "branch": "release", "dir": "documentation" }
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `name` | *(required)* | Project name in URLs: `/p/<name>/...`. Lowercase-kebab-case. |
| `repo` | *(required)* | HTTPS clone URL |
| `branch` | `main` | Branch whose docs are shown |
| `dir` | `docs` | Folder in the repository that holds the docs |
| `private` | *(follow GitHub)* | `true` hides the project from readers who are not signed in, `false` shows it. Left out, it follows the GitHub repo. See [Private projects](04-private-projects.md) |
| `github` | from `repo` | `owner/name` of the GitHub repo whose visibility the project follows, if `repo` is not a `github.com` URL |
| `token` | *(`GIT_TOKEN`)* | Name of the token to fetch this project with: `"token": "work"` uses the `GIT_TOKEN_WORK` environment variable. See [Several tokens](#several-tokens) |
| `madeBy` | *(none)* | Shows a **Made by …** badge on the home page, e.g. `"madeBy": "Claude"` for a project built by an AI assistant. Up to 60 characters |

docs-hub rereads `projects.json` on every sync, so a new project appears at the next sync without a restart.
For private GitHub repositories, set `GIT_TOKEN` to a fine-grained token with read-only **Contents** access to them.
The token is sent only to `github.com` (see `GIT_TOKEN_HOST`) and is never stored in the clones.

### Several tokens

A fine-grained GitHub token reaches the repositories of one owner only. To serve private repositories of several owners
(say your own account and an organization), give each owner its own token:

1. Set one environment variable per token: `GIT_TOKEN_<NAME>`, e.g. `GIT_TOKEN_WORK=github_pat_...`.
   With Docker Compose, add it to the service's `environment` too: `- GIT_TOKEN_WORK=${GIT_TOKEN_WORK:-}`.
2. Name the token in each project that needs it: `"token": "work"`. Names may hold letters, digits, `_` and `-`;
   `"my-org"` reads `GIT_TOKEN_MY_ORG`.

Projects without `token` keep using `GIT_TOKEN`. The named token is used both to fetch the repository and to ask GitHub
whether it is private. If the variable is not set, docs-hub logs a warning and fetches without a token.
The **+ Add repository** API takes the same `token` and `madeBy` fields.

## Keeping docs in sync

docs-hub syncs:

- at start,
- every `SYNC_INTERVAL_MIN` minutes (default 15),
- and right away when something calls `POST /api/sync`.

Trigger a sync after a merge, either from a GitHub webhook or by hand:

```bash
# all projects, or one with ?project=NAME
curl -fsS -X POST -H "Authorization: Bearer $DOCS_HUB_TOKEN" "$DOCS_HUB_URL/api/sync?project=my-project"
```

**GitHub webhook:** in the repository settings, add a webhook with payload URL `https://docs.example.com/api/sync`,
content type `application/json`, the API token as its **secret**, and the **Pushes** and **Repository** events.
docs-hub checks the signature and syncs every project that uses that repository.
