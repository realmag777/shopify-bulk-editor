# Installing Shopify Bulk Editor on your own server

> **No server needed?** The editor also runs on your own computer with Docker Desktop, for free: [RUN-ON-YOUR-COMPUTER.md](RUN-ON-YOUR-COMPUTER.md). This guide is for a rented server that runs around the clock.

This guide takes you from "I have a Shopify store" to "the editor opens inside my Shopify admin", on a server you rent yourself. Plan about an hour. No programming is needed. You will copy commands into a terminal, and every command is given in full.

If you would rather have an AI agent do it (Claude Code, Codex and the like), give it SSH access to the server and point it at [INSTALL-FOR-AI-AGENTS.md](INSTALL-FOR-AI-AGENTS.md). You will still have to do three things yourself:
- buy the server and the domain;
- sign in to Shopify;
- press "Install".

> **Things change.** Shopify moves buttons and renames pages every year. Hosting providers do too. If a screen does not look like it is described here, look for the same idea under a nearby name. Shopify's own guide for the same steps is at <https://shopify.dev/docs/apps/build/dev-dashboard/create-apps-using-dev-dashboard>. Everything that runs on your server is pinned to fixed versions and will keep working.

**Contents**

1. [What you need](#1-what-you-need)
2. [Rent a server](#2-rent-a-server)
3. [Point a domain at it](#3-point-a-domain-at-it)
4. [Connect to the server](#4-connect-to-the-server)
5. [Prepare the server](#5-prepare-the-server)
6. [Download the editor](#6-download-the-editor)
7. [Create the app in Shopify](#7-create-the-app-in-shopify)
8. [Fill in the settings file](#8-fill-in-the-settings-file)
9. [Start it](#9-start-it)
10. [Send the app's configuration to Shopify](#10-send-the-apps-configuration-to-shopify)
11. [Install it on your store](#11-install-it-on-your-store)
12. [Everyday care: updates, backups, logs](#12-everyday-care-updates-backups-logs)
13. [When something goes wrong](#13-when-something-goes-wrong)

---

## 1. What you need

| What | Why | Cost |
|---|---|---|
| A VPS: **2 GB RAM, 1–2 vCPU, 20 GB SSD or more, Ubuntu 24.04** | Runs the editor | The cheapest plan of that size, typically $4–12 a month |
| A domain or subdomain, e.g. `editor.yourshop.com` | Shopify only talks to apps over HTTPS on a real domain | A subdomain of a domain you already own is free |
| A Shopify store you own (or where you are staff with the right to develop apps) | Where the editor will be installed | — |
| A computer with a browser and a terminal | Windows 10/11, macOS and Linux all have `ssh` built in | — |

**Why 2 GB of RAM.** Here is what each part used while the app was working: syncing the catalogue, running a bulk operation and rolling it back.

| Part | Memory |
|---|---|
| web process | ~100 MB |
| worker | ~90 MB |
| Redis | ~20 MB |
| MariaDB, with the small-server profile this project ships (`docker/mariadb/my.small.cnf`) | 100–400 MB |
| Caddy | ~30 MB |
| **Total** | **≈ 0.65 GB** |

Ubuntu and Docker themselves take about 0.3–0.4 GB. That makes about 1 GB in use, and 2 GB leaves the other half for peaks. A 1 GB server can work for a small catalogue with a swap file, but it will be slow under load and is not recommended.

**Why 20 GB of disk.**

| What | Size |
|---|---|
| Ubuntu | ~3 GB |
| Docker images (Node, MariaDB, Redis, Caddy) | ~1.5 GB |
| Empty database with its logs | ~0.4 GB |
| Catalogue mirror | a few kilobytes per product: 10 000 products is about 100 MB |

10 GB is enough to start; 20 GB leaves room for backups and logs.

**Your store's size.** One server like this handles one store of tens of thousands of products comfortably. The editor writes at the speed Shopify allows your store, and the server is never the bottleneck.

## 2. Rent a server

Any VPS provider works: Hetzner, DigitalOcean, Vultr, Linode, OVH, Contabo or a local one.

When ordering:

- **Image / OS:** Ubuntu 24.04 LTS.
- **Size:** 2 GB RAM (see above).
- **Location:** near you or near your customers; it does not matter much.
- **Authentication:** an SSH key if the provider offers it, otherwise a root password. The provider shows how to add a key. If you use a password, keep it in a password manager.

When the server is ready, write down its **public IPv4 address**, e.g. `203.0.113.10`.

## 3. Point a domain at it

In the DNS settings of your domain (at your registrar, or Cloudflare, …) add a record:

| Type | Name | Value |
|---|---|---|
| `A` | `editor` (for `editor.yourshop.com`) | your server's IP |

If you use Cloudflare, set the record to **DNS only** (grey cloud), not proxied: the server gets its own certificate.

Check after a few minutes, on your computer:

```bash
nslookup editor.yourshop.com
```

It must answer with your server's IP. Do not go on to step 9 until it does.

## 4. Connect to the server

Open a terminal on your computer (Windows: "Terminal" or "PowerShell"; macOS: "Terminal") and run:

```bash
ssh root@203.0.113.10
```

Use your server's IP instead of `203.0.113.10`. Answer `yes` to the question about the fingerprint the first time. If you chose a password, type it; nothing is shown while you type.

You are on the server when the prompt changes to something like `root@your-server:~#`. **All commands from here on are typed on the server**, unless a step says otherwise.

## 5. Prepare the server

Copy and run these blocks one at a time.

**Updates:**

```bash
apt update && apt -y upgrade
```

**Firewall: only SSH and the web:**

```bash
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw --force enable
```

**A swap file.** It is a safety net if memory runs short for a moment:

```bash
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

**Docker** (the official install script from docker.com):

```bash
curl -fsSL https://get.docker.com | sh
docker compose version
```

The last command must print `Docker Compose version v2.24` or newer.

## 6. Download the editor

```bash
git clone https://github.com/realmag777/shopify-bulk-editor.git /opt/shopify-bulk-editor
cd /opt/shopify-bulk-editor
```

From now on, run commands from this folder. If you log in again later, start with `cd /opt/shopify-bulk-editor`.

The production commands are long. Create a short alias for them, saved for future logins too:

```bash
echo "alias sbe='docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile full'" >> ~/.bashrc
source ~/.bashrc
```

From here on, `sbe up -d` means "start everything", `sbe logs web` means "show the web process's log", and so on.

## 7. Create the app in Shopify

Your copy of the editor needs an "app" in Shopify. The app is its identity: a name, a Client ID and a Client secret.

1. Open the **Dev Dashboard**:
   - from your store admin: click the store name at the bottom left → **Dev Dashboard**;
   - or go to **Settings → Apps → Develop apps**;
   - or open <https://dev.shopify.com/dashboard/> directly.

   You do not need a Shopify Partner account.
2. **Create app** → give it a name, e.g. `Bulk Editor`.
3. If it asks for a first version right away, fill in:
   - **App URL:** `https://editor.yourshop.com` (your domain from step 3);
   - **Scopes:** `read_products,write_products`;
   - **Embed app in Shopify admin**, if the form asks: yes.

   Release it. Step 10 will replace this version with the full configuration anyway.
4. In the app's **Settings → Access requests**, press **Enable bulk queries**.
   - Without it, the editor cannot read your catalogue: the first sync fails with "Access denied for bulkOperationRunQuery".
   - Shopify turns it off again after 31 days without a bulk query; switch it on again there if a full sync ever fails that way.
5. Still in **Settings**, the **Credentials** card shows the **Client ID** and the **Client secret**. You need both in the next step.

   Treat the secret like a password: never post it anywhere, and do not paste it into a chat.

## 8. Fill in the settings file

Make the settings file from the template and protect it:

```bash
cp .env.example .env
chmod 600 .env
```

Generate the passwords and the encryption key. These commands write random values straight into the file, so you never have to see or copy them:

```bash
sed -i "s|^DB_PASSWORD=.*|DB_PASSWORD=$(openssl rand -hex 24)|" .env
sed -i "s|^MARIADB_ROOT_PASSWORD=.*|MARIADB_ROOT_PASSWORD=$(openssl rand -hex 24)|" .env
sed -i "s|^ENCRYPTION_KEY=.*|ENCRYPTION_KEY=$(openssl rand -base64 32)|" .env
```

Now open the file in the editor `nano`:

```bash
nano .env
```

Set these lines. Leave every line not listed here as it is: empty means "use the default".

```dotenv
NODE_ENV=production
PORT=8150
LOG_LEVEL=info
LOG_DIR=off

SHOPIFY_API_KEY=<the Client ID from step 7>
SHOPIFY_API_SECRET=<the Client secret from step 7>
APP_URL=https://editor.yourshop.com
APP_DOMAIN=editor.yourshop.com
SHOPIFY_API_VERSION=2026-07
SHOPIFY_SCOPES=read_products,write_products

DB_HOST=mariadb
DB_PORT=3306
DB_USER=sbe_app
DB_CORE_NAME=sbe_core
DB_POOL_MIN=2
DB_POOL_MAX=20

REDIS_HOST=redis
REDIS_PORT=6379
```

Save with **Ctrl+O**, **Enter**, then leave with **Ctrl+X**.

**Keep a copy of `.env` somewhere safe**, such as a password manager, not a chat or an email. The `ENCRYPTION_KEY` in it locks the store tokens in the database. If you lose it, the app has to be reinstalled.

## 9. Start it

Start the database and Redis first. On their first start they create the database user:

```bash
sbe up -d mariadb redis
```

Build the app and create the central database's tables:

```bash
sbe build
sbe run --rm web node src/core/db/migrate.js
```

The last command prints the migrations it applied and must end without errors.

Start everything:

```bash
sbe up -d
sbe ps
```

All five services must be `running` (or `healthy`): `sbe-mariadb`, `sbe-redis`, `sbe-web`, `sbe-worker`, `sbe-caddy`.

Check from the outside. You can run this on the server or on your computer:

```bash
curl https://editor.yourshop.com/health
```

The answer must be `{"ok":true,"env":"production"}`. The first request can take up to a minute while Caddy gets the HTTPS certificate.

If the web process stopped, its log names the missing or wrong setting: `sbe logs web`. See also [section 13](#13-when-something-goes-wrong).

## 10. Send the app's configuration to Shopify

Shopify needs to know your app's address and which events to send it: product changes, and the app being removed. The file `shopify.app.toml` describes all of that. You fill in three things and send it with Shopify's command-line tool.

**1. Edit the file:**

```bash
nano shopify.app.toml
```

Change these lines:

```toml
client_id = "<the Client ID from step 7>"
name = "Bulk Editor"
application_url = "https://editor.yourshop.com"
```

In the `[auth]` block:

```toml
redirect_urls = [ "https://editor.yourshop.com/auth/callback" ]
```

The app has no page at that address; it signs in through Shopify's managed installation. Shopify still requires the field to be filled. Save and leave (**Ctrl+O**, **Enter**, **Ctrl+X**).

**2. Send it.** The tool needs Node.js and Git; this command runs it in a throwaway container that has both:

```bash
docker run --rm -it -v "$PWD":/app -w /app node:22 npx -y @shopify/cli@latest app deploy
```

- It shows a link and a code to sign in to Shopify. Open the link **on your computer**, sign in with the account that owns the store, and confirm the code.
- If it asks which app to use, choose the one you created in step 7.
- When it asks whether to release a new version, answer **yes**.

When it finishes, the Dev Dashboard shows a new version of your app, with your URL and the webhook subscriptions.

> If this command fails because Shopify changed the tool, the same result can be reached in the Dev Dashboard: create a new **version** with the App URL, the redirect URL and the scopes above, and release it. The webhook subscriptions are listed in `shopify.app.toml` under `[webhooks]`. Without them the editor still works, but sees changes made elsewhere in Shopify only at its hourly reconciliation, not instantly.

## 11. Install it on your store

1. In the Dev Dashboard, open your app.
2. Click **Install app**, at the top of the **Installs** card or in the "…" menu of the app.
3. Choose your store → **Install**.
4. Shopify asks you to approve the access: **view and edit products**. Approve it.

The editor opens inside your Shopify admin, and from now on it is in the admin's left menu under **Apps**.

**First steps in the editor:**

1. **Home** must say "The app is installed and ready."
2. The first sync starts by itself at installation and copies your catalogue into the editor's mirror. On a store of a few hundred products it takes seconds, on tens of thousands a few minutes. Watch it with `sbe logs -f worker`: it ends with "Full sync finished".
3. Open **Products**: your catalogue is there.
4. Try it on one product first: edit a title in its cell, check it in Shopify's own product page, and change it back.
5. **Access** decides what your staff may do in the editor. The store owner may do everything. Anybody else has no access until you give it to them there.

## 12. Everyday care: updates, backups, logs

**Update to the newest version:**

```bash
cd /opt/shopify-bulk-editor
git pull
sbe build
sbe run --rm web node src/core/db/migrate.js
sbe up -d
```

The migration command updates the central database and every installed shop's database. It is safe to run again.

**Back up the databases** (run it daily, e.g. with `crontab -e`):

```bash
mkdir -p /opt/backups
docker exec sbe-mariadb sh -c 'mariadb-dump -uroot -p"$MARIADB_ROOT_PASSWORD" --all-databases --single-transaction' | gzip > /opt/backups/sbe-$(date +%F).sql.gz
```

Copy the backups off the server from time to time. Shopify keeps the products themselves; the backup holds the editor's own data: the journal used for rollback, operations, access rights and the inbox.

**Logs:**

```bash
sbe logs --tail 100 web
sbe logs --tail 100 worker
sbe logs -f worker           # follow live, Ctrl+C to stop
```

**Restart, stop:**

```bash
sbe restart web worker
sbe down                      # stops everything; data stays in Docker volumes
```

**Turning plans and points back on.** For anyone who wants to run it as a paid service: set `"billing": {"enabled": true}` in `config/business.json`, read `config/business.README.md`, and restart web and worker.

## 13. When something goes wrong

| What you see | Why | What to do |
|---|---|---|
| `sbe up` says `set APP_DOMAIN in .env` (or another `set … in .env`) | A required line in `.env` is empty | Fill it in (step 8) |
| `sbe-web` keeps restarting; `sbe logs web` lists settings | The app checks its settings at start and names each missing or wrong one | Fix those lines in `.env`, then `sbe up -d` |
| `curl https://…/health` does not connect, or certificate error | DNS does not point at the server yet, or ports 80/443 are closed | `nslookup` your domain (step 3); `ufw status`; `sbe logs caddy` |
| Cloudflare: "too many redirects" or a certificate error | The record is proxied (orange cloud) | Set it to DNS only (grey cloud) |
| In Shopify the app page is blank or says it refused to connect | `application_url` in `shopify.app.toml` and `APP_URL` in `.env` differ, or step 10 was not done | Make them the same `https://` address; repeat step 10 |
| "The app is not installed" / an error about the token on first open | `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET` do not belong to the app you installed | Copy them again from the app's Settings (step 7), `sbe up -d` |
| Products page is empty, the worker log says "Access denied for bulkOperationRunQuery" | Bulk queries are not enabled for the app | Dev Dashboard → your app → Settings → Access requests → Enable bulk queries. On a fresh install, start again from an empty database: `sbe down -v`, then step 9 (this deletes the editor's own data, not your products), and open the app |
| An operation says "discrepancy" | Another app or a person changed the same value while the operation ran | Open it in the Inbox; pause apps that sync prices or stock during big operations |
| The server is slow, `free -m` shows little memory | Too little RAM for the catalogue | Use a 2 GB server or larger; with 4 GB+, raise `innodb_buffer_pool_size` in `docker/mariadb/my.small.cnf` to about a quarter of RAM |

Still stuck: open an issue at <https://github.com/realmag777/shopify-bulk-editor/issues> with the output of `sbe ps` and the last lines of `sbe logs web` and `sbe logs worker`. **Remove any secrets from the logs first.**
