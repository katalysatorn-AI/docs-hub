# TODO

## Move docs into each project's repo

Today every project's pages live in docs-hub's `data/` folder, and docs-hub keeps its own page history in `data/.history/`. Move the docs into the repos they describe and let git handle the history.

- [x] Each project keeps its pages in its own repo, under `docs/` (README.md first, same conventions as now).
- [x] docs-hub stores a git clone of each project's docs under `docs/` (one folder per project) and serves pages from there.
- [x] Keep the clones up to date (pull on a webhook or a timer), and show which commit each page comes from.
- [x] Replace the manual history with git history: page history, old versions (`?rev=`) and per-release views (`?v=1.0.0`) read from git commits and tags. Retire `data/.history/` and the `version:`/`commit:` save-stamping.
- [x] Decide what happens to the write API (`PUT`/`DELETE /api/raw/...`): remove it, or make it commit to the project's repo.
- [x] Migrate the existing pages into their repos, keeping their history where possible (OneTicket and workouts PRs).
- [x] Update the docs-hub rules in `~/.claude/CLAUDE.md` to the new flow (edit `docs/` in the repo, commit with the change).
