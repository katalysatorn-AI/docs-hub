# Private projects and sign-in

A project's docs are **private when its GitHub repository is private**. docs-hub asks GitHub (with `GIT_TOKEN`) at every sync,
and a signed webhook applies a change right away: add the **Repository** event to the webhook to catch a repo made private or public.
While docs-hub does not know yet (GitHub unreachable, or the repo not found), a GitHub-hosted project counts as private.
Projects whose repo is not on GitHub are public unless marked.

To override, set `"private": true` or `"private": false` on the project in `projects.json`.
You can also add `private: true` to the frontmatter of its `docs/README.md`; that always makes it private:

```markdown
---
private: true
---

# My Project
```

A private project is left out of the project list, search and live updates.
Its pages, files, history and releases answer `404 Not found` to everyone else, so its name does not leak.
Two kinds of reader can see it:

- people signed in to the web UI through OpenID Connect (the **Sign in** link in the top bar), and
- API clients that send `Authorization: Bearer <API_TOKEN>`.

Without OpenID Connect configured, nobody can sign in, so private projects are only reachable with the API token.
docs-hub never shows anything outside `docs/`, even for public projects.

## Sign-in with OpenID Connect

docs-hub signs readers in with any OpenID Connect provider (Keycloak, Authentik, Authelia, Zitadel, Google, ...).
It uses the authorization code flow with PKCE, and keeps the session in a signed, HttpOnly cookie.

1. Register a client at your provider. Set its redirect URI to `<PUBLIC_URL>/auth/callback`, for example `https://docs.example.com/auth/callback`.
2. Set these variables on the container:

| Variable | Required | Purpose |
|---|---|---|
| `OIDC_ISSUER` | yes | Issuer URL, for example `https://id.example.com/realms/main`. docs-hub reads `<issuer>/.well-known/openid-configuration` |
| `OIDC_CLIENT_ID` | yes | Client ID |
| `OIDC_CLIENT_SECRET` | for confidential clients | Client secret. Leave it empty for a public client |
| `PUBLIC_URL` | yes | The URL readers open docs-hub at, for example `https://docs.example.com` or `http://localhost:3200` |
| `SESSION_SECRET` | recommended | Long random string that signs session cookies (`openssl rand -hex 32`). If it is unset, a new one is made at every start and everyone is signed out |
| `OIDC_ALLOWED_USERS` | no | Comma-separated emails or subject IDs that may sign in. If it is unset, every account the provider signs in may read private projects |
| `OIDC_SCOPES` | no | Default `openid profile email` |
| `SESSION_HOURS` | no | How long a sign-in lasts. Default `168` (7 days) |

Sign-in is off while `OIDC_ISSUER`, `OIDC_CLIENT_ID` or `PUBLIC_URL` is unset.
With an `https://` `PUBLIC_URL`, cookies are marked `Secure`.
If your provider lets anyone create an account, set `OIDC_ALLOWED_USERS`.
