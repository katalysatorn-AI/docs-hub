# Writing docs

For people and agents who write the docs of a project that docs-hub serves.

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

## Updating docs (also for Claude and other agents)

Edit the markdown files under `docs/` in the project repository, and commit them with the change they describe.
docs-hub shows the default branch, so docs go live when the change is merged (or pushed) there and docs-hub syncs.

There is no write API: docs change only through commits, so their history matches the code's.

## Conventions

1. One docs-hub project per repository or service, with a lowercase-kebab-case name.
2. `docs/README.md` starts with `# Title` and a one-paragraph summary.
3. Link between pages with **relative** links: `[setup](setup.md)`, `[db](architecture/database.md)`.
4. Update existing pages instead of creating near-duplicates.
5. Keep images next to the docs, for example in `docs/images/`, and reference them relatively.
6. Write docs for people who deploy the project themselves: use `localhost:<port>` and placeholders such as `https://app.example.com`, not your own hosts or domains.

## History and releases

- **History** on a page lists every commit that changed it, with view and diff. Deleted pages keep their history.
- **Changes** in the sidebar lists recent page changes across the project. Click a release or commit badge to see every change in it.
- **Releases are git tags** named `v1.2.3` or `1.2.3` on the shown branch. A commit belongs to the first release that contains it; later commits are unreleased.
- **Browsing an older release:** once a project has release tags, a **Version** dropdown appears in its sidebar. Pick `1.0.0` and every page shows as it was at tag `v1.0.0`. The URL is `/p/<project>/<page>?v=1.0.0`. Pages added later show "Not in v1.0.0".

Nothing needs to be stamped in the docs: no `version:` or `commit:` frontmatter. Tag releases in git as usual.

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
