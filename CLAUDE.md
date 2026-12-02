# Notes for AI coding agents

- **Asked to deploy or install this app?** Follow [docs/INSTALL-FOR-AI-AGENTS.md](docs/INSTALL-FOR-AI-AGENTS.md). The human version is [docs/INSTALL.md](docs/INSTALL.md).
- **Asked to change the code?** Read on.

## Stack and rules of the codebase

- **Node.js 26, ES modules only.** Express, Nunjucks, knex over mysql2 (MariaDB), BullMQ over ioredis.
  - No ORM.
  - No front-end framework and no build step: plain browser ES modules in `public/`, server-rendered pages in `views/`.
  - Shopify App Bridge comes from Shopify's CDN.
- **Tests: `node:test` and `node:assert` only.** Run `npm test`; it needs MariaDB and Redis from `docker compose up -d`. The tests use their own databases and Redis prefix.
- **Shopify: Admin GraphQL API only, never REST.** The version is pinned in `.env` (`SHOPIFY_API_VERSION`) and in `shopify.app.toml` (`[webhooks] api_version`). Change both together, deliberately.
- **Database access only through `src/core/db/`.**
  - A shop's database name always comes from the central database (`sbe_core.shops`) for a verified shop, never from a request.
- **Secrets only in `.env`.**
  - Shop access tokens are stored encrypted (AES-256-GCM, `ENCRYPTION_KEY`).
  - Tokens never go to logs, not even in part.
- **Every request to `/api/*` checks the Shopify session token.** Every webhook checks its HMAC before anything else.
- **Merchant data is never passed to `Helper.create_element` as a string.** A string goes to `innerHTML`; set data with `textContent`. `tests/ui-sources.test.js` guards this.
- File and folder names are kebab-case.
- **Design documents**: `docs/ARCHITECTURE.md`, `docs/DATA_MODEL.md`, `docs/HOOKS_AND_EXTENSIONS.md`, `docs/DECISIONS.md`.
  - Code comments cite them by id: `D-…` for decisions, `S-…` for facts checked against Shopify's documentation, `I-…` for smaller decisions of the engineer, `R-…` for review remarks.
- **Plans and points are switched off** by `billing.enabled` in `config/business.json`.
  - Every bypass is marked `BILLING - off in the open edition (D-129)`.
  - Tests run with billing on, through a temporary copy of the file (`tests/helpers/global-setup.js`).
