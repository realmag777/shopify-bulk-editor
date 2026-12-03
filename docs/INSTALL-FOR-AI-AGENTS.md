# Deploying Shopify Bulk Editor: instructions for AI agents

You are an AI coding agent (Claude Code, Codex, or similar). A person asked you to deploy this app for them. This file is your runbook.

**Which path?**
- "On my computer", or no server mentioned: follow [RUN-ON-YOUR-COMPUTER.md](RUN-ON-YOUR-COMPUTER.md). It is Docker Desktop plus a free Cloudflare quick tunnel (`docker-compose.local.yml`), and it was verified end to end on Windows. Run every command yourself. Rule 0 below still applies: the person creates the app in the Dev Dashboard, enables bulk queries, pastes the client secret and presses Install.
- A rented server over SSH: the rest of this file. The human-oriented version, with the reasoning behind each step, is [INSTALL.md](INSTALL.md); read it too if anything here is unclear.

**This file may be outdated when you read it.** It was written in December 2026 against Shopify Admin API 2026-07, Shopify CLI 3.x and Docker Compose 2.24+. Shopify moves dashboards and renames CLI commands often.
- Where a step does not match what you see, use your judgement.
- Check Shopify's current documentation at <https://shopify.dev/docs/apps> and adapt.
- Prefer the smallest change that keeps the intent of the step.
- Tell the person what you changed and why.
- Do not change the app's code to work around hosting problems.

---

## 0. Ground rules

1. **The person does every sign-in and every purchase.** Never type passwords, never create accounts for them, never buy the server or the domain.
   - Shopify sign-in is a device-code flow in step 7: give them the link and the code, then wait.
   - If you were given SSH access, use it. Never ask for an account password in chat.
2. **Secrets stay on the server.**
   - Generate passwords and keys on the server, straight into `.env` (step 5). Never print them, never echo `.env`, never put them in commit messages, issues or chat.
   - The person enters the Shopify Client secret themselves (step 5); do not ask them to paste it to you.
   - When you show logs, check them for tokens first.
3. **Ask before anything that touches their live store** beyond installing the app: running bulk operations, editing products. Installing and the first full sync only read the catalogue.
4. **Stop and report** if a step fails twice the same way. Include the exact command and its output, secrets redacted.

## 1. Gather inputs from the person

Ask for all of these at once:

| Input | Example | Notes |
|---|---|---|
| SSH access to a VPS | `root@203.0.113.10` with a key loaded in your environment | Ubuntu 24.04, ≥ 2 GB RAM, ≥ 20 GB disk. If they have none yet: they rent one (INSTALL.md §1–2). 1 GB works only with swap and a small catalogue. |
| Domain for the app | `editor.example.com` | They create an `A` record to the server's IP. Cloudflare: DNS only, not proxied. |
| Shopify store | `example.myshopify.com` | They must own it or have app-development rights. |

Verify before going on:

```bash
ssh -o BatchMode=yes root@SERVER 'cat /etc/os-release | head -2; free -m; df -h /'
getent hosts DOMAIN   # or: dig +short DOMAIN - must print the server's IP
```

## 2. Prepare the server

Run on the server. All commands are idempotent.

```bash
apt-get update && DEBIAN_FRONTEND=noninteractive apt-get -y upgrade
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp && ufw --force enable
[ -f /swapfile ] || { fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab; }
command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
docker compose version   # need >= 2.24 (docker-compose.prod.yml uses !reset)
```

Notes:
- **Ports.** Docker-published ports bypass `ufw`. That is fine here: only Caddy publishes 80/443 to the world. MariaDB, Redis and web bind to `127.0.0.1` in `docker-compose.yml`.
- **Non-root user.** If the person wants one, create it and add it to the `docker` group. The steps below assume root, for brevity.

## 3. Get the code

```bash
git clone https://github.com/realmag777/shopify-bulk-editor.git /opt/shopify-bulk-editor
cd /opt/shopify-bulk-editor
echo "alias sbe='docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile full'" >> ~/.bashrc
```

In non-interactive shells aliases do not expand. Use the full form:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile full <command>
```

Below, `$SBE` stands for that prefix:

```bash
SBE="docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile full"
```

## 4. Create the Shopify app (the person does it, you guide)

Tell the person, adapting to what they see:

1. Open the Dev Dashboard: <https://dev.shopify.com/dashboard/>, or from the store admin, Settings → Apps → Develop apps. No Partner account is needed.
2. **Create app**, name it e.g. `Bulk Editor`.
3. If it asks for a first version, give it:
   - App URL `https://DOMAIN`;
   - scopes `read_products,write_products`;
   - embedded: yes.

   Release it.
4. **Settings → Access requests → Enable bulk queries.** This is required: without it the first full sync fails with "Access denied for bulkOperationRunQuery". Shopify turns it off after 31 days without a bulk query.
5. In the app's **Settings → Credentials** they will find the **Client ID**, which you may see, and the **Client secret**, which they enter themselves in step 5.

## 5. Write `.env`

```bash
cd /opt/shopify-bulk-editor
[ -f .env ] || cp .env.example .env
chmod 600 .env
set_env() { grep -q "^$1=" .env && sed -i "s|^$1=.*|$1=$2|" .env || echo "$1=$2" >> .env; }
set_env NODE_ENV production
set_env PORT 8150
set_env LOG_LEVEL info
set_env LOG_DIR off
set_env APP_URL "https://DOMAIN"
set_env APP_DOMAIN "DOMAIN"
set_env SHOPIFY_API_VERSION 2026-07
set_env SHOPIFY_SCOPES read_products,write_products
set_env SHOPIFY_API_KEY "CLIENT_ID"
set_env DB_HOST mariadb
set_env DB_PORT 3306
set_env DB_USER sbe_app
set_env DB_CORE_NAME sbe_core
set_env DB_POOL_MIN 2
set_env DB_POOL_MAX 20
set_env REDIS_HOST redis
set_env REDIS_PORT 6379
# Secrets: generated here, never printed. Only set when empty, so a rerun never rotates them.
grep -q '^DB_PASSWORD=.\+' .env || set_env DB_PASSWORD "$(openssl rand -hex 24)"
grep -q '^MARIADB_ROOT_PASSWORD=.\+' .env || set_env MARIADB_ROOT_PASSWORD "$(openssl rand -hex 24)"
grep -q '^ENCRYPTION_KEY=.\+' .env || set_env ENCRYPTION_KEY "$(openssl rand -base64 32)"
```

**Never rotate the database passwords after the first start.** MariaDB stores them in its volume on first boot. **Never rotate `ENCRYPTION_KEY`.** Stored shop tokens become unreadable and the app must be reinstalled.

**The Client secret.** Ask the person to enter it themselves, on the server:
- either `nano /opt/shopify-bulk-editor/.env` and fill in `SHOPIFY_API_SECRET=`;
- or run `read -rs S && sed -i "s|^SHOPIFY_API_SECRET=.*|SHOPIFY_API_SECRET=$S|" /opt/shopify-bulk-editor/.env; unset S` and paste.

Check that it is filled, without printing it:

```bash
grep -c '^SHOPIFY_API_SECRET=.\+' .env   # must print 1
```

Leave `PARTNER_API_TOKEN`, `PARTNER_ORG_ID` and `ACCESS_RIGHTS` empty. Plans and points are off (`config/business.json` → `billing.enabled: false`). `ACCESS_RIGHTS` empty means per-person rights are enforced: the store owner has everything.

## 6. Start and migrate

```bash
cd /opt/shopify-bulk-editor
$SBE up -d mariadb redis
$SBE build
$SBE run --rm web node src/core/db/migrate.js      # core + every shop DB; idempotent
$SBE up -d
$SBE ps                                              # 5 services: mariadb, redis, web, worker, caddy
curl -fsS https://DOMAIN/health                      # {"ok":true,"env":"production"}
```

If `web` restarts in a loop, `$SBE logs --tail 50 web` lists every bad or missing variable by name: the app validates its whole environment at start. Caddy needs DNS to point at the server and port 80 open to get its certificate; `$SBE logs caddy` shows the ACME exchange.

## 7. Release the app configuration with Shopify CLI

Edit `shopify.app.toml`:
- `client_id` = the Client ID;
- `name` = the app's name;
- `application_url` = `https://DOMAIN`;
- `[auth] redirect_urls` = `["https://DOMAIN/auth/callback"]`.

The app uses managed installation and token exchange, so it serves no OAuth callback; Shopify still requires the field. Keep:
- `[access_scopes]`;
- both `[[webhooks.subscriptions]]` blocks;
- `[webhooks] api_version = "2026-07"`;
- `embedded = true`.

Then:

```bash
docker run --rm -it -v /opt/shopify-bulk-editor:/app -w /app node:22 npx -y @shopify/cli@latest app deploy
```

- It needs a TTY. In a non-interactive SSH session, use `ssh -t`.
- It prints a device-code sign-in URL. Give the URL and the code to the person and wait until they confirm.
- If it asks which app, choose theirs. Answer yes to releasing a new version.
- This exact containerised invocation has not been tested end to end. If the CLI wants `node_modules`, run `npm ci` inside the same container first.
- **Fallback.** Install Node 22+ on the server, or have the person run the same command on their computer in a clone of the repository with the same `shopify.app.toml`.
- **Last resort.** The person creates a new app version by hand in the Dev Dashboard. Without the webhook subscriptions the app still works, but sees outside changes only at its hourly reconciliation.

## 8. Install on the store and smoke-test

The person:
1. Dev Dashboard → the app → **Install app** (the Installs card) → chooses their store → Install → approves "view and edit products".
2. Opens the app from Shopify admin → Apps. **Home** must say "The app is installed and ready."
3. The first full sync starts by itself at installation and copies the catalogue into the mirror. Watch it with `$SBE logs -f worker`: "Full sync finished". If it says "Access denied for bulkOperationRunQuery", bulk queries are off (step 4, item 4).
   - The sync is queued only when a shop becomes active, and production has no full-sync button.
   - On a fresh install with no data worth keeping, enable bulk queries, then `$SBE down -v && $SBE up -d`, re-run the migration and open the app again. **`-v` deletes the editor's databases.**
   - Otherwise tell the person; do not wipe data.
4. **Products** lists the catalogue.

Your checks on the server:

```bash
$SBE logs --tail 30 worker | grep -i -E 'error|fail' || echo "no errors"
$SBE exec mariadb sh -c 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" -N -e "SELECT id, shop_domain, status, db_name FROM sbe_core.shops"'
```

The shop must be `active`, with a `db_name` like `sbe_t_1`.

Offer the person a one-product test: edit a title in its cell, check it on Shopify's product page, edit it back. Do not run bulk operations on their catalogue without their explicit go-ahead.

## 9. Leave it maintainable

- **Daily backup.** Suggest a cron entry, and tell the person where backups go and that they should be copied off the server:

  ```bash
  ( crontab -l 2>/dev/null; echo '15 3 * * * mkdir -p /opt/backups && docker exec sbe-mariadb sh -c '"'"'mariadb-dump -uroot -p"$MARIADB_ROOT_PASSWORD" --all-databases --single-transaction'"'"' | gzip > /opt/backups/sbe-$(date +\%F).sql.gz && find /opt/backups -name "sbe-*.sql.gz" -mtime +14 -delete' ) | crontab -
  ```
- **Updates:**

  ```bash
  cd /opt/shopify-bulk-editor && git pull && $SBE build && $SBE run --rm web node src/core/db/migrate.js && $SBE up -d
  ```
- **What to tell the person at the end:**
  - the app's URL;
  - where `.env` is, and that they must keep a copy of it in a password manager, because `ENCRYPTION_KEY` cannot be recovered;
  - the backup location;
  - the update command;
  - what you could not verify.

## Facts about this app worth knowing

- **Processes.**
  - `web`: `src/server.js`, port 8150 inside the network; Caddy proxies `https://DOMAIN` to it.
  - `worker`: `src/worker.js`, BullMQ queues `webhook`, `sync`, `write`, `preview`.
  - Both read the same `.env`.
- **Databases.**
  - MariaDB holds `sbe_core` and one `sbe_t_<shopId>` per installed shop. The app user `sbe_app` has rights on `sbe\_t\_%` and creates shop databases itself (`docker/mariadb/init/001-grants.sql`). Keep `DB_USER=sbe_app`.
  - Redis must keep `noeviction` (set in compose); BullMQ breaks otherwise.
- **Memory:**

  | Part | Memory |
  |---|---|
  | web | ~100 MB |
  | worker | ~90 MB |
  | Redis | ~20 MB |
  | MariaDB, `docker/mariadb/my.small.cnf` | 100–400 MB |
  | Caddy | ~30 MB |

  With ≥ 4 GB RAM, raise `innodb_buffer_pool_size` in `my.small.cnf` to ~25% of RAM and restart mariadb.
- **Logs** go to stdout (`LOG_DIR=off`); read them with `$SBE logs`. Never paste raw logs publicly without checking for tokens; the app itself never logs tokens.
- **Plans and points: one switch.** `billing.enabled` in `config/business.json`, off. Do not turn it on unless the person asks; it needs a Partner API token and paid plans configured in Shopify.
- **Tests** (for code changes, not deployment): `docker run --rm --network sbe_default -v "$PWD:/app" -w /app -e DB_HOST=mariadb -e DB_PORT=3306 -e REDIS_HOST=redis -e REDIS_PORT=6379 node:26-slim npm test`, with the dev `.env` present. They use their own databases and Redis prefix.
- **Documentation of the design**: `docs/ARCHITECTURE.md`, `docs/DATA_MODEL.md`, `docs/DECISIONS.md`. Code comments cite those documents by id (`D-…`, `S-…`).
