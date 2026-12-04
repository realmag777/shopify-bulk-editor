# Shopify Bulk Editor (Mintwort)

**Free, open-source, self-hosted bulk product editor for Shopify.**

You edit your catalogue in a spreadsheet-style table or change thousands of products in one go. Every bulk change is previewed before anything is written. While it runs, you can follow it on every page. When it is done, one click rolls it back.

It runs on your own computer, or on one cheap VPS if you want it online around the clock. There is no subscription, no limit on products or operations, and your catalogue data stays on your machine.

Video walkthrough: [Mintwort: Free Shopify Bulk Editor — Claude Code Sets It Up for You](https://www.youtube.com/watch?v=foZuUrhAHEg).

For those who like to read, here is the link to the guide: [Free Shopify Bulk Editor on Your Own Computer — Step-by-Step Guide](https://infohell.com/guides/free-shopify-bulk-editor-mintwort-guide).

![Home](docs/images/01-home.png)

---

## What it does

- **A table of your products.**
  - Search by title or SKU.
  - Filter by status, vendor, type, tag, price range and compare-at price; find products without a SKU.
  - Choose 10 to 100 rows per page.
- **Edit a cell in place.** Title, price, status, vendor or type: the value goes to Shopify at once, and the cell shows when it has arrived.
- **Bulk edit the checked rows, or everything the filters find.**
  - Fields: titles, prices, compare-at prices, statuses, vendors, product types, tags, SKUs and barcodes.
  - Prices can be set, raised or lowered by an amount or a percent, with optional rounding rules.
  - Tags can be added or removed.
- **Preview before writing.**
  - Before anything is written you see what will change, what is already so and what cannot be changed, product by product.
  - You confirm by typing the number of products.
- **Operations run in the background.**
  - A worker writes them at the speed Shopify allows your store, with a progress bar on every page.
  - Another program writing over a value during an operation is reported as a discrepancy, never silently overwritten.
- **One-click rollback.** Every value an operation wrote goes back to what it was before, even if it was changed again afterwards.
- **Inbox and catalogue checks.** Discrepancies, failed operations and catalogue problems, such as products without a description or image, are collected in one place.
- **Staff access rights.** Per person and per tool: who may view, edit cells, bulk edit, roll back, manage access. Shopify's own staff permissions always apply on top.
- **Stays in sync.** The first full sync starts by itself when the app is installed; after that, webhooks and an hourly reconciliation keep the catalogue mirror up to date.

| | |
|---|---|
| ![Products](docs/images/02-products-filtered.jpg) | ![Bulk edit preview](docs/images/03-bulk-edit-preview.jpg) |
| Products, filtered by a tag | Bulk edit: the preview before confirming |
| ![Running](docs/images/04-operation-running.jpg) | ![Finished](docs/images/05-operation-finished.jpg) |
| The operation running: new values on their way | Finished: 2 of 2, no discrepancies |
| ![Rollback preview](docs/images/06-rollback-preview.jpg) | ![Rollback finished](docs/images/07-rollback-finished.jpg) |
| Rollback: what will return | Rolled back |
| ![Operations](docs/images/08-operations.jpg) | ![Inbox](docs/images/09-inbox.jpg) |
| All operations, with rollback | Inbox |

## Install it

**The quickest way:** install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and [Claude Code](https://claude.com/claude-code), then tell Claude Code:

> Clone https://github.com/realmag777/shopify-bulk-editor and deploy it on my computer, following docs/RUN-ON-YOUR-COMPUTER.md.

| Where it runs | Read |
|---|---|
| **Your own computer** — free, no server, data stays on your machine | [docs/RUN-ON-YOUR-COMPUTER.md](docs/RUN-ON-YOUR-COMPUTER.md) |
| A rented server (VPS) — runs around the clock, from about $5 a month | [docs/INSTALL.md](docs/INSTALL.md) — step by step, about an hour |
| You are an AI coding agent asked to deploy it | [docs/INSTALL-FOR-AI-AGENTS.md](docs/INSTALL-FOR-AI-AGENTS.md) |

**What you need:**
- **On your computer:** Docker Desktop, and the computer switched on while you use the editor.
- **On a server:** a VPS with **2 GB RAM, 1–2 vCPU, 20 GB SSD**, Ubuntu 24.04 or Debian, and a domain or subdomain pointed at it. The free `<ip>.sslip.io` names work too.
- Either way, a Shopify store you own.

Everything runs in Docker: MariaDB, Redis, the web process and the worker. On a server Caddy adds HTTPS; on your computer a free Cloudflare tunnel gives Shopify a way in.

Measured memory while working:

| Process | Memory |
|---|---|
| web | ~100 MB |
| worker | ~90 MB |
| Redis | ~20 MB |
| MariaDB, small-server profile | 100–400 MB |
| Caddy | ~30 MB |
| **Total** | **≈ 0.7 GB** |

2 GB leaves room for the OS, Docker and a full catalogue sync. [Details](docs/INSTALL.md#1-what-you-need).

## How it is built

- **Node.js** (ES modules), **Express**, **knex** over **MariaDB**, **BullMQ** over **Redis**. Tests use `node:test`.
- **Front end:** plain browser JavaScript modules and server-rendered Nunjucks pages; no framework, no build step. Shopify App Bridge from Shopify's CDN.
- **Shopify Admin GraphQL API**, pinned version (`SHOPIFY_API_VERSION`, 2026-07). Embedded app with managed installation and token exchange, so the app has no OAuth routes of its own.
- **Two processes.**
  - `src/server.js` — pages, API, webhooks.
  - `src/worker.js` — queues: catalogue sync, writes, webhooks, previews, hourly reconciliation.
- **Databases.**
  - One central database, `sbe_core`.
  - One database per installed shop, `sbe_t_<id>`, holding a mirror of the shop's catalogue, the change journal used for rollback, operations and the inbox.
  - Shop access tokens are stored encrypted (AES-256-GCM).
- **Design documents.** The code comments refer to them by number, e.g. `D-058` for a decision or `S-11` for a fact checked against Shopify's documentation:
  - [ARCHITECTURE](docs/ARCHITECTURE.md);
  - [DATA_MODEL](docs/DATA_MODEL.md);
  - [HOOKS_AND_EXTENSIONS](docs/HOOKS_AND_EXTENSIONS.md);
  - [DECISIONS](docs/DECISIONS.md).

## Plans and points: switched off

The project started as a commercial app with plans and points per operation. That code is still here but switched off by **one switch**: `billing.enabled` in [config/business.json](config/business.json), `false` by default.

With it off:
- everything is free and unlimited;
- no points are reserved or spent;
- the app never asks Shopify about a subscription;
- the pages say nothing about points.

Every place the switch bypasses is marked in the code with `BILLING - off in the open edition (D-129)`. The test suite runs with billing **on**, on a temporary copy of the file, so that code keeps working if anyone wants it back.

## Development

Day-to-day development runs the web process under Shopify CLI on your machine, with MariaDB and Redis in Docker:

```bash
cp .env.example .env            # fill in DB/Redis/ENCRYPTION_KEY; see comments in the file
docker compose up -d            # MariaDB and Redis
npm install
npm run migrate
shopify app dev                 # web process, tunnel, dev store (needs your own app: shopify app config link)
npm run worker:dev              # in a second terminal
```

Tests need MariaDB and Redis running (they use their own databases and Redis prefix):

```bash
npm test
```

Last run on 2 December 2026, on a clean checkout of this repository: **1360 of 1360 passed** on Linux (`node:26-slim`).

## License

[MIT](LICENSE). Not affiliated with or endorsed by Shopify.
