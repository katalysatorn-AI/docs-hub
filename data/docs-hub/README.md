---
title: Docs Hub
description: How this documentation server works and how humans and agents add or update docs.
---

# Docs Hub

A live documentation site for all projects. Every top-level folder in the docs
directory is a **project**, and every `.md` file inside it is a **page**. Changes
show up in open browsers within a second. You never need to restart the container.

- **Web UI:** http://localhost:3200
- **Docs folder on the host:** `/opt/stacks/docs/data`

## Layout

```
/opt/stacks/docs/data/
├── my-project/
│   ├── README.md          ← project overview (shown on the home page card)
│   ├── setup.md
│   ├── architecture/
│   │   ├── README.md      ← optional section index
│   │   └── database.md
│   └── images/diagram.png
└── another-project/
    └── README.md
```

- `README.md` or `index.md` is the landing page of a project or folder.
- The first `# Heading` is the page title. You can also set it with frontmatter (`title:`).
- The project card shows the first paragraph of the README, or `description:` from its frontmatter.
- Sorting is alphabetical and numbers sort naturally, so you can prefix files with `01-`, `02-` to order them.
- Files and folders that start with `.` are ignored.
- Only these file types are served or accepted by the API: `.md`, `.markdown`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.ico`, `.pdf`. Other files in the folder stay private.
- Symlinks are ignored and never followed. Copy files in; don't link them.

## Writing docs: for Claude / agents

### Option A: write files directly (same machine)

Create or edit markdown files under `/opt/stacks/docs/data/<project>/`.
That's all you need to do: the server watches the folder and pushes updates to the browser.

```bash
mkdir -p /opt/stacks/docs/data/my-project
$EDITOR /opt/stacks/docs/data/my-project/README.md
```

### Option B: HTTP API (from anywhere on the network)

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/projects` | List projects |
| `GET` | `/api/tree?project=NAME` | Page tree of a project |
| `GET` | `/api/raw/<project>/<path>.md` | Read raw markdown |
| `PUT` | `/api/raw/<project>/<path>.md` | Create or replace a file (body = file content; folders auto-created) |
| `DELETE` | `/api/raw/<project>/<path>.md` | Delete a file (`?recursive=1` for folders) |
| `GET` | `/api/search?q=TEXT[&project=NAME]` | Full-text search |
| `GET` | `/api/page?path=<project>/<path>` | Rendered HTML + metadata (`commit`, `version` from frontmatter) |
| `GET` | `/api/history?path=<project>/<path>.md` | Every saved version of a page, newest first |
| `GET` | `/api/history?project=NAME[&commit=SHA][&version=X]` | Recent changes across a project, optionally only those for one commit or version |
| `GET` | `/api/raw/<project>/<path>.md?rev=REV` | Raw markdown of an old version |
| `GET` | `/api/page?path=<project>/<path>.md&rev=REV` | Rendered old version |
| `GET` | `/api/versions?project=NAME` or `?path=<page>` | Releases (`version:` values) that have docs, newest first |
| `GET` | `/api/page?path=<project>/<path>&version=1.0.0` | A page as it was for a release |
| `GET` | `/api/raw/<project>/<path>.md?version=1.0.0` | Raw markdown of a page for a release |

```bash
# create / update a page
curl -X PUT -H "Authorization: Bearer $DOCS_HUB_TOKEN" --data-binary @setup.md http://localhost:3200/api/raw/my-project/setup.md

# or inline
curl -X PUT -H "Authorization: Bearer $DOCS_HUB_TOKEN" http://localhost:3200/api/raw/my-project/notes.md --data-binary $'# Notes\n\nHello.'

# upload an image and reference it as ![diagram](images/diagram.png)
curl -X PUT -H "Authorization: Bearer $DOCS_HUB_TOKEN" --data-binary @diagram.png http://localhost:3200/api/raw/my-project/images/diagram.png
```

Writes need the API key: add `-H "Authorization: Bearer $DOCS_HUB_TOKEN"` to every `PUT` or `DELETE`.
Claude sessions on this machine get `$DOCS_HUB_TOKEN` and `$DOCS_HUB_URL` from `~/.claude/settings.json`.
The web UI is read-only.

### History and source versions

Every change to a `.md` page is saved, whether it came through the API or a direct file edit.
Edits made while the server was down are picked up at the next start.
In the UI, open **History** on a page to see, view and diff old versions,
or **Changes** in the sidebar to see recent changes across the project.
Deleted pages keep their history.

**Browsing an older release.** Once pages carry `version:`, a **Version** dropdown appears above each page.
Pick `1.0.0` and every page shows as it was for 1.0.0, even after it was updated for 1.1.0.
Links keep you in that release until you pick **Latest**. The URL is `/p/<project>/<page>?v=1.0.0`.
For each page, docs-hub shows its last save pinned to that version.
If the page was not updated for that release, it shows the last save from the newest earlier release.

Pin each page to the state of the code it describes with frontmatter:

```markdown
---
commit: 3f2c9a1e8b7d
version: 1.4.0
---

# Setup
```

- `commit:` is the git commit of the documented repository (`git rev-parse HEAD`). Use the full or short SHA.
- `version:` is the release the page describes, such as a tag or `package.json` version.
- Both are optional. The page header and each history entry show them.
  `?commit=<sha prefix>` on `/api/history?project=...` lists every page saved for that commit.

History lives in `<docs>/.history/` (hidden, never served directly).
Set `HISTORY=0` to turn it off. Delete `.history/` to drop all history.

### Conventions

1. Use one project folder per repository or service, with a lowercase-kebab-case name.
2. Every project has a `README.md` that starts with `# Title` and a one-paragraph summary.
3. Link between pages with **relative** links: `[setup](setup.md)`, `[db](architecture/database.md)`.
4. Update existing pages instead of creating near-duplicates. Read the tree first (`ls -R` or `/api/tree`).
5. Keep images next to the docs, for example in `images/`, and reference them relatively.
6. When a page describes a codebase, set `commit:` (and `version:` if the project has releases) in its frontmatter, and update them every time you update the page.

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
