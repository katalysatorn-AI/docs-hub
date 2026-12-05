# docs-hub

Self-hosted, live-reloading markdown documentation server for multiple projects.

- UI: http://localhost:3200
- Docs live in `./data/<project>/**/*.md`. Edits appear in the browser right away, with no restart.
- Full usage, including the HTTP API and agent conventions: [`data/docs-hub/README.md`](data/docs-hub/README.md), which you can also read in the UI.

```bash
docker compose up -d --build     # start / rebuild after changing app/
docker compose logs -f           # logs
```

Options (set in `.env`):

| Variable | Default | Purpose |
|---|---|---|
| `API_TOKEN` | *(empty)* | Required for API writes (`PUT`/`DELETE`) as `Authorization: Bearer <token>`. If it is unset, the API is read-only. The web UI is always read-only. |
| `POLL_INTERVAL_MS` | `0` | Poll for changes instead of using inotify. Only needed for mounts without inotify, such as `/mnt/c/...` on WSL |

Only `app/` is code. Content in `data/` is mounted, never baked into the image.

## License

docs-hub is source-available under the [docs-hub Noncommercial License 1.0.0](LICENSE.md), based on PolyForm Noncommercial 1.0.0.

- **Free:** personal use, hobby projects, study and research, and use by charities, schools and other educational institutions, and public research organizations.
- **Needs a paid license:** any commercial use, including use by or for a business, and any use by government bodies or agencies.

For commercial or government licensing, email me@katalysatorn.xyz.
