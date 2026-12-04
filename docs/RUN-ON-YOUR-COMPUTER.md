# For sellers: run the bulk editor on your own computer

You can run this Shopify bulk editor on the computer you already have: Windows, macOS or Linux. You do not need to rent a server, and it costs nothing. Your catalogue mirror, the history of every change and your operations live in a database on your machine. Shopify reaches the app through a free Cloudflare tunnel, so traffic between Shopify and your computer passes through Cloudflare's network.

If you would rather keep it running around the clock, put it on a small rented server instead: [INSTALL.md](INSTALL.md).

## The easy way: let Claude Code do it

You do not need to understand how any of this works.

1. Install **Docker Desktop**: <https://www.docker.com/products/docker-desktop/>. Start it and wait until it says it is running.
2. Install **Claude Code**: <https://claude.com/claude-code>.
3. Open Claude Code in an empty folder and say:

   > Clone https://github.com/realmag777/shopify-bulk-editor and deploy it on my computer, following docs/RUN-ON-YOUR-COMPUTER.md. Tell me what I need to do myself.

   A shorter way works too: paste the link and write "Deploy this on my computer and tell me everything I need to do." Don't want to type the link? Send Claude Code a photo or a screenshot of it. If Docker Desktop is not installed yet, Claude Code asks you to install it.

   The whole process is shown in the video: <https://www.youtube.com/watch?v=foZuUrhAHEg>.

   For those who like to read, here is the link to the guide: <https://infohell.com/guides/free-shopify-bulk-editor-mintwort-guide>.

Claude Code runs every command. You do four things yourself, because they are your accounts and your keys:
- sign in to Shopify and create the app in the Dev Dashboard. Claude Code tells you exactly what to type;
- switch on **bulk queries** for the app;
- paste the app's **client secret** into the settings file;
- press **Install** on your store.

## What you need

- **Docker Desktop** running. The editor uses about 0.7 GB of memory while it works, so any computer that runs Docker Desktop comfortably will do.
- **A Shopify store you own**, or where you may develop apps.
- **The computer switched on while you use the editor.**
  - While it is off, Shopify keeps product changes made elsewhere and the editor catches up within the hour after it starts again.
  - Nothing is lost, and operations wait in the queue.

## Step by step, by hand

All commands are typed in a terminal (PowerShell on Windows, Terminal on macOS), in the folder of the project. They are the same on every system.

### 1. Get the code

```bash
git clone https://github.com/realmag777/shopify-bulk-editor.git
cd shopify-bulk-editor
```

No git? On the GitHub page press **Code → Download ZIP**, unpack it and open a terminal in that folder.

### 2. Start the tunnel and get your address

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml --profile full up -d tunnel
docker logs sbe-tunnel
```

In the log, find the line with an address like `https://some-random-words.trycloudflare.com`. That is your app's address. Copy it; below it is called **YOUR-ADDRESS**.

### 3. Create the app in Shopify

1. Open the **Dev Dashboard**: <https://dev.shopify.com/dashboard/>, or from your store admin: Settings → Apps → Develop apps. No Partner account is needed.
2. **Apps → Create app → Create app manually.** Fill in:
   - **App name:** `Bulk Editor`;
   - **App URL:** YOUR-ADDRESS;
   - **Embed app in Shopify admin:** on;
   - **Allowed redirection URL(s):** YOUR-ADDRESS followed by `/auth/callback`;
   - **Scopes:** `read_products,write_products`;
   - **Webhooks API version:** `2026-07`.
3. **Create app → Release.**
4. **Settings → Access requests → Enable bulk queries.**
   - Without it, the editor cannot read your catalogue.
   - Shopify switches it off again after 31 days without a full catalogue read. If that happens, switch it on again here, then press **Home → Run full sync** in the editor.
5. In **Settings → Credentials** you see the **Client ID** and the **Client secret**. Keep this page open.

### 4. Write the settings file

Replace YOUR-ADDRESS and YOUR-CLIENT-ID below with your own:

```bash
docker run --rm -v "${PWD}:/app" -w /app node:26-slim node scripts/make-env.mjs APP_URL=YOUR-ADDRESS SHOPIFY_API_KEY=YOUR-CLIENT-ID
```

This creates `.env` and generates the database passwords and the encryption key, without showing them.

Now open `.env` in a text editor (Notepad, TextEdit). Find the line `SHOPIFY_API_SECRET=`, paste the Client secret right after the `=` and save. **Never share this file**, and keep a copy in a password manager: the encryption key in it cannot be recovered.

### 5. Start the editor

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml --profile full up -d mariadb redis
docker compose -f docker-compose.yml -f docker-compose.local.yml --profile full build
docker compose -f docker-compose.yml -f docker-compose.local.yml --profile full run --rm web node src/core/db/migrate.js
docker compose -f docker-compose.yml -f docker-compose.local.yml --profile full up -d
```

The first build takes a few minutes. Then open YOUR-ADDRESS followed by `/health` in a browser: it must say `{"ok":true,"env":"production"}`.

### 6. Install it on your store

In the Dev Dashboard, open your app. In the **Installs** card press **Install app** (on a development store: **Test app**), choose your store and press **Install**. Shopify asks for one permission: to view and edit products.

The editor opens inside your Shopify admin and starts copying your catalogue at once. A few hundred products take seconds. Then open **Products**.

## Every day

- Start **Docker Desktop**. The editor's containers start with it.
- **The tunnel gets a new address every time it starts:** after a restart of the computer or of Docker. Then:
  1. `docker logs sbe-tunnel` shows the new address.
  2. In the Dev Dashboard: your app → **Versions → Create version**, put the new address in App URL and in the redirection URL, and **Release**.
  3. In `.env`, set `APP_URL=` to the new address, then run `docker compose -f docker-compose.yml -f docker-compose.local.yml --profile full up -d`.

  Or just tell Claude Code: "my tunnel address changed, update it".
- **A fixed address** that never changes needs a free Cloudflare account and a domain of your own. It is a *named* tunnel: <https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/>. Ask Claude Code to set it up in place of the `tunnel` service in `docker-compose.local.yml`.

## Good to know

- **Changes made elsewhere in Shopify** reach the editor at its hourly reconciliation. An app made with the form above has no webhook subscriptions.
  - To get them instantly, release the app's configuration from `shopify.app.toml` with Shopify CLI: `shopify app deploy`, see [INSTALL.md](INSTALL.md), step 10.
  - Claude Code can do this for you; it needs you to sign in to Shopify once.
- **Stop it:** `docker compose -f docker-compose.yml -f docker-compose.local.yml --profile full down`. Your data stays in Docker volumes.
- **Update to a newer version:** `git pull`, then run step 5 again.
- **Everything is open.** If something is missing, change it, or ask Claude Code to. The code is on GitHub under the MIT license.
