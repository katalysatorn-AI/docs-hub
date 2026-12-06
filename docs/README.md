---
title: Docs Hub
description: How this documentation server works and how humans and agents add or update docs.
---

# Docs Hub

A documentation site for many projects. Each project keeps its docs in its own git repository, under `docs/`. docs-hub keeps a clone of each repository and serves only the files under `docs/`. Page history, old versions and release views all come from git.

- **Web UI:** http://localhost:3200
- **Source of the docs:** each project's repository, folder `docs/` on its default branch

## Sections

1. **[User guide](01-user-guide/README.md)**: for people who run docs-hub themselves or write docs for it. Install with Docker, add projects, write docs, private projects and sign-in.
2. **[Developer guide](02-developer-guide/README.md)**: for developers and agents who work on docs-hub itself. Architecture, HTTP API, tests and releases.
