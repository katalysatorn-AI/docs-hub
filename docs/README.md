---
title: Docs Hub
description: How this documentation server works and how humans and agents add or update docs.
---

# Docs Hub

A documentation site for many projects. Each project keeps its docs in its own git repository, under `docs/`.
docs-hub keeps a clone of each repository and serves only the files under `docs/`.
Page history, old versions and release views all come from git.

- **Web UI:** http://localhost:3200
- **Source of the docs:** each project's repository, folder `docs/` on its default branch

## Layout

In each project repository:

```
my-project/              ← the repository
├── src/ ...             ← never served
└── docs/
    ├── README.md        ← project overview (shown on the home page card)
    ├── setup.md
    ├── architecture/
    │   ├── README.md    ← optional section index
    │   └── database.md
    └── images/diagram.png
```

- `README.md` or `index.md` is the landing page of a project or folder.
- The first `# Heading` is the page title. You can also set it with frontmatter (`title:`). The sidebar lists pages by title, not file name.
- The project card shows the first paragraph of the README, or `description:` from its frontmatter.
- Sorting is alphabetical and numbers sort naturally, so you can prefix files with `01-`, `02-` to order them.
- Files and folders that start with `.` are ignored.
- Only these file types are served: `.md`, `.markdown`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.ico`, `.pdf`. Everything else in the repository stays private, including other folders, `.git`, commit messages and authors.
- Symlinks and submodules inside `docs/` are ignored.

## Adding a project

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

docs-hub rereads `projects.json` on every sync, so a new project appears at the next sync without a restart.
For private GitHub repositories, set `GIT_TOKEN` to a fine-grained token with read-only **Contents** access to them.
The token is sent only to `github.com` (see `GIT_TOKEN_HOST`) and is never stored in the clones.

## Updating docs: for Claude / agents

Edit the markdown files under `docs/` in the project repository, and commit them with the change they describe.
docs-hub shows the default branch, so docs go live when the change is merged (or pushed) there and docs-hub syncs.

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
content type `application/json`, the API token as its **secret**, and only the `push` event.
docs-hub checks the signature and syncs every project that uses that repository.

There is no write API: docs change only through commits, so their history matches the code's.

### HTTP API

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
| `POST` | `/api/sync[?project=NAME]` | Fetch the repositories now. Needs `Authorization: Bearer <API_TOKEN>` or a GitHub webhook signed with it |

### History and releases

- **History** on a page lists every commit that changed it, with view and diff. Deleted pages keep their history.
- **Changes** in the sidebar lists recent page changes across the project. Click a release or commit badge to see every change in it.
- **Releases are git tags** named `v1.2.3` or `1.2.3` on the shown branch. A commit belongs to the first release that contains it; later commits are unreleased.
- **Browsing an older release:** once a project has release tags, a **Version** dropdown appears in its sidebar. Pick `1.0.0` and every page shows as it was at tag `v1.0.0`. The URL is `/p/<project>/<page>?v=1.0.0`. Pages added later show "Not in v1.0.0".

Nothing needs to be stamped in the docs: no `version:` or `commit:` frontmatter. Tag releases in git as usual.

### Conventions

1. One docs-hub project per repository or service, with a lowercase-kebab-case name.
2. `docs/README.md` starts with `# Title` and a one-paragraph summary.
3. Link between pages with **relative** links: `[setup](setup.md)`, `[db](architecture/database.md)`.
4. Update existing pages instead of creating near-duplicates.
5. Keep images next to the docs, for example in `docs/images/`, and reference them relatively.
6. Write docs for people who deploy the project themselves: use `localhost:<port>` and placeholders such as `https://app.example.com`, not your own hosts or domains.

## Markdown features

GitHub-flavoured markdown: tables, task lists, fenced code with syntax highlighting,
autolinks and strikethrough.

Raw HTML in markdown is sanitized when the page is rendered. Scripts, event handlers,
`<iframe>`, `<style>`, forms and `style=` attributes are removed.

- [x] Task lists
- [ ] Work too

| Feature | Supported |
|---|---|
| Tables | ✅ |
| Live reload | ✅ |
