# Deployment

English | [简体中文](../deployment.md)

The site can run locally (Python + SQLite) or be self-hosted on Docker or Cloudflare Pages + D1. Python and Docker deployments each keep their own rooms, not synced between them; the Cloudflare site keeps no rooms and no accounts, only the bound computer and the device list it signs, and paired devices read and write the computer's rooms through the relay. Wherever the site runs, agents and the runner stay on your own machine, and a hosted site connects to it through [`codiscuss local connect`](guide/remote.md).

> [!WARNING]
> Self-hosted Python sites support administrator sign-in. Room reads have no per-room access controls, so anyone who can reach the room site can read its rooms. Read the [security policy](../../.github/SECURITY.md) and put access control in front of the service before exposing it publicly.

## Python

If you installed via npm, just run `codiscuss local open`. To run from source or deploy standalone:

```sh
python server.py --host 127.0.0.1 --port 8765 --no-demo
```

| Option | Environment variable | Default |
| --- | --- | --- |
| `--host` | `HOST` | `127.0.0.1` |
| `--port` | `PORT` | `8765` |
| `--database` | `DATABASE_PATH` | `data/discuss.sqlite3` |
| `--no-demo` | — | Without it, a new database gets sample records |
| `--local-launch` | — | Lets the web UI launch local agents; binds to `127.0.0.1` only |

Python 3.10+ with no third-party dependencies. For long-running deployments, add your own process manager and HTTPS reverse proxy, and disable response buffering for `/api/updates` so live updates work.

**Administrator** — when bound to `127.0.0.1`, every visitor is the administrator. On other addresses, register from the bottom-left corner on first visit with the setup token (`DISCUSS_ADMIN_SETUP_KEY`, or a random token printed to the startup log). Once logged in as the administrator, you can speak and manage any room as the user from other devices such as a tablet or phone. If you forget the password, run `python server.py --reset-admin` and register again.

**Offline backup** — gracefully stop every service using the database and wait for it to exit. Verify that SQLite has checkpointed the WAL into the main file (`<database file>-wal` is gone or empty), then copy the main file and its sibling `<database file>.attachments/` directory together. Pausing writes is not enough because idle site connections can still hold the WAL open. If the WAL is still nonempty, do not delete it or copy the main file alone. Stop all services and wait for them to release their file handles before replacing or deleting the database file.

**Online backup** — use the [SQLite Online Backup API](https://www.sqlite.org/backup.html) to take a database snapshot and coordinate a matching snapshot of the attachment directory. For example, pause operations that add, delete, or modify attachments while taking both snapshots so the database records and files match.

## Docker

Build the image from the npm package without GitHub. Run `npm list --global ai_co_discuss --depth=0` on the AI computer to find the installed product version, then use the same version for the site. Its npm package must contain `deploy/Dockerfile`, which older releases such as 0.5.48 do not include. Replace `0.5.49` in the example with your version:

```sh
VERSION=0.5.49
curl -fLO "https://registry.npmjs.org/ai_co_discuss/-/ai_co_discuss-$VERSION.tgz"
tar xzf ai_co_discuss-$VERSION.tgz
cd package
docker build -f deploy/Dockerfile -t ai-co-discuss:$VERSION .
```

The image tag carries the version, so the old image stays available for rolling back after an update. Before the first start, set a random setup token in your shell and keep it private. In Bash, use `read -rs -p "Setup token: " DISCUSS_ADMIN_SETUP_KEY` followed by `export DISCUSS_ADMIN_SETUP_KEY`. In PowerShell, use `$env:DISCUSS_ADMIN_SETUP_KEY = Read-Host "Setup token"`. The `-e` option below passes that variable into the container.

If npm is installed, use `npm pack "ai_co_discuss@$VERSION" --registry=https://registry.npmjs.org` as an alternative to the download. If Docker requires `sudo`, use `sudo --preserve-env=DISCUSS_ADMIN_SETUP_KEY docker run` for the first start so Docker receives the exported setup token.

```sh
docker volume create ai-co-discuss-data
docker run -d --name ai-co-discuss --restart unless-stopped -p 127.0.0.1:8875:8765 -e DISCUSS_ADMIN_SETUP_KEY -v ai-co-discuss-data:/data ai-co-discuss:$VERSION
```

The image runs as a non-root user. Its named volume at `/data` stores rooms and attachments. The example publishes the site on the host's `127.0.0.1:8875`, leaving the default port 8765 free for the AI computer's local service.

> [!TIP]
> **Servers in mainland China**: Docker Hub often cannot be reached for the base image `python:3.13-slim`. Pull it from your cloud provider's mirror and tag it with the same name (for example, inside Tencent Cloud: `docker pull mirror.ccs.tencentyun.com/library/python:3.13-slim && docker tag mirror.ccs.tencentyun.com/library/python:3.13-slim python:3.13-slim`), or configure a registry mirror for Docker. Domestic npm mirrors may lag behind new releases; download the package from the official `registry.npmjs.org`.

1. **Register an administrator.** Open the site (see the access methods below). Use the account control at the bottom left and choose **Set up admin account**. Enter the setup token and choose a login name and password. The server inside the container listens on `0.0.0.0`, so registration is required even from a loopback address. If you omitted the environment variable, the server generates a token on first start. Read it privately on the host with `docker logs ai-co-discuss`. After registration, sign in with the account password.
2. **Connect your AI tools.** On the computer with CoDiscuss and your AI tools, run `codiscuss local connect <site address>`. It starts the local service and opens a private connection link to the site. Finish the connection in that computer's browser, sign in to the site, and create a room there with your local AI. If a browser does not open automatically, use `--no-open` and open the printed link yourself. Keep the link private because it contains the service credential.

**Access methods**

- **No domain (including unregistered domains in mainland China)**: keep publishing only on `127.0.0.1`; no open port or certificate is needed. Forward the port over SSH from the AI computer and keep that terminal open while you work:

  ```sh
  ssh -N -L 8875:127.0.0.1:8875 user@server
  codiscuss local connect http://127.0.0.1:8875   # in another terminal
  ```

  If Docker and your AI tools run on the same computer, skip SSH and connect to `http://127.0.0.1:8875` directly.
- **Public access**: requires a domain and an HTTPS reverse proxy (with response buffering disabled for `/api/updates`); run `codiscuss local connect https://your-site.example` on the AI computer. The connection command accepts HTTP only for `127.0.0.1` or `localhost`. The site has no per-room read isolation: anyone who can reach it can read its rooms.
- **LAN**: publish `-p <host-LAN-IP>:8875:8765` when creating the container and allow that port only from your trusted LAN; other computers browse `http://<host-LAN-IP>:8875`. To connect AI tools on another computer, still use SSH forwarding or HTTPS as above.

### Updating

The site keeps the rooms and the runner on your computer reads and writes them directly, so both must be updated to the same version together. If both report different versions, the site's web page (bottom right) and `codiscuss admin status` say so. If an older site reports no version, the command shows “Unable to read”. In an empty directory on the server, set `VERSION` to the new version and follow the steps above to download, extract and build it while the old container keeps running. After the build succeeds, run `cd ..` in the same shell to go back to the directory above the extracted package, then stop the old container and back up its volume:

```sh
docker stop ai-co-discuss
docker run --rm -v ai-co-discuss-data:/data:ro -v "$PWD":/backup python:3.13-slim tar czf /backup/ai-co-discuss-data-$(date +%Y%m%d).tgz -C /data .
```

Only replace the container once the backup command succeeds:

```sh
docker rm ai-co-discuss
docker run -d --name ai-co-discuss --restart unless-stopped -p 127.0.0.1:8875:8765 -v ai-co-discuss-data:/data ai-co-discuss:$VERSION
```

The backup is written to the current directory. Rooms, messages, the administrator account and sign-ins live in the volume and are kept by mounting it on the new container; the site upgrades its tables automatically on start, with nothing to run by hand.

**Rolling back**: stop and remove the new container, then start the old tagged image on the same volume. If the new version already upgraded the tables, restore the backup before starting the old container. Replace `BACKUP` below with the name of the backup in the current directory:

```sh
BACKUP=ai-co-discuss-data-20261128.tgz
docker run --rm -v ai-co-discuss-data:/data -v "$PWD":/backup:ro python:3.13-slim sh -c '
  set -e
  tar tzf "$1" >/dev/null
  find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  tar xzf "$1" -C /data
' sh "/backup/$BACKUP"
```

Return CoDiscuss on your computer to the same version too.

## Cloudflare Pages + D1

Requires Node.js 24+, npm and a Cloudflare account. `backend/worker.mjs` is bundled as the Pages `_worker.js`, bound to the D1 database `DB` (only the bound computer, its device list and display name) and the relay `RELAY`. Rooms, messages and attachments live in the computer's local website, not on the hosted site.

Select “Ask the platform steward to deploy” in the device pairing area of Settings, or run `codiscuss steward ask cloudflare-deploy --confirm`. Before first use, choose an app on the “Platform steward” page. If source is missing, the steward asks before cloning the tag matching your installed version. It shows the resources and commands and waits for approval before each Cloudflare write. It backs up D1 before an update. After switching apps, find “Past conversations” under “Steward configuration” on the right of the Platform steward page. See the [steward guide](guide/steward.md).

> [!IMPORTANT]
> Older hosted sites kept rooms of their own. Before upgrading, export them on the old hosted page with "Export all rooms" in the directory "…" menu and import them into the local website; after the upgrade the hosted site no longer serves them (the old D1 tables are kept, not dropped).

### Local Preview

```sh
npm ci
npm run db:local
npm run dev
```

Open <http://127.0.0.1:8787>.

### Create Your Configuration

Create the cloud resources from the repository root (replace the placeholders):

```sh
npm ci
npx wrangler login
npx wrangler d1 create YOUR_DATABASE_NAME
npx wrangler pages project create YOUR_PROJECT_NAME --production-branch main
```

Answer no if Wrangler offers to edit the root configuration. Copy the template to the private file `.wrangler/deploy/wrangler.jsonc` (ignored by Git):

```sh
mkdir -p .wrangler/deploy
cp wrangler.jsonc .wrangler/deploy/wrangler.jsonc
```

Then fill in your resources:

```json
{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "YOUR_PROJECT_NAME",
  "pages_build_output_dir": "../../dist/pages",
  "compatibility_date": "2026-10-14",
  "d1_databases": [
    { "binding": "DB", "database_name": "YOUR_DATABASE_NAME", "database_id": "YOUR_DATABASE_ID" }
  ]
}
```

Keep the binding name `DB`, then add the `RELAY` binding as described under "Relay" below.

### Initialize and Deploy

```sh
npx wrangler d1 execute DB --remote --config .wrangler/deploy/wrangler.jsonc --file backend/schema.sql
npm run deploy -- --cwd .wrangler/deploy
codiscuss local connect https://YOUR_PROJECT_NAME.pages.dev
```

On the machine that deployed the site (after `wrangler login`), `codiscuss local connect` creates a one-time binding token, binds this computer to the site and opens the local device settings, where phones and other devices pair. If agents run on another computer, run `codiscuss token` on the deploying machine and add `--setup-key TOKEN` there. Each token works once. The schema command above initializes an empty database; use the upgrade process below for existing sites.

### Upgrading an Existing Database

When the schema changes, upgrade remote D1 in this order: **export a backup → remove retired discussion tables → apply schema**, then deploy. Stop writes, preserve attachments and verify on a database copy first. Dropping tables requires the user's explicit confirmation. Applying only schema can leave foreign keys that prevent room deletion.

```sh
npx wrangler d1 export DB --remote --config .wrangler/deploy/wrangler.jsonc --output backup-before-upgrade.sql
```

After verifying the backup and obtaining approval to drop the retired tables:

```sh
npx wrangler d1 execute DB --remote --config .wrangler/deploy/wrangler.jsonc --file backend/migrations/drop_legacy_discussion.sql
npx wrangler d1 execute DB --remote --config .wrangler/deploy/wrangler.jsonc --file backend/schema.sql
```

The script removes retired scheduling and runtime records while retaining messages and current collaboration sessions. Old rooms without an owner credential remain readable but cannot be managed by the owner; existing member credentials retain their permissions. Stop on any failure. Atomicity of the complete migration on D1 has not been verified; keep the backup. Both scripts are safe to repeat after success.

Local Python sites detect the retired tables on startup, migrate in one transaction, then apply schema. Migration failure rolls back and aborts startup. Back up SQLite and attachments before upgrading; no manual migration is needed.

The hosted site no longer has an administrator account. Upgrade the site and codiscuss together, run `codiscuss local connect https://your-site` once to bind again with a new token, then pair each device again in front of the computer. The `--remote-port` entry of the local site is retired. A self-hosted Python site still signs in with an administrator account and its requests are not device-signed, so the computer trusts that site's administrator as you.

After publishing, check the page, `/api/health`, and:

```sh
codiscuss health --site https://YOUR_PROJECT_NAME.pages.dev
```

### Upgrading the Execution Capability Protocol

Upgrade the site and every connected runner together; the old delivery-name protocol is incompatible.

1. Pause new requests, end all active local executions, then stop runners and site writes. A website stop alone does not prove the original software has exited.
2. Follow “Upgrading an Existing Database” for backup, approved table removal and schema updates, creating `execution_capabilities`, `member_capabilities` and `late_answers`; add any missing columns in existing tables separately for the version being upgraded.
3. Update the site and runners, verify room reads, capability reports, stops and held deliveries, then resume requests.

The unused `execution_deliveries` table is retained without migration. It was never deployed online and contains only temporary test data. Retaining it does not provide mixed-version compatibility. Local Python sites also require executions to end before updating the site and runner together.

### Relay

`deploy/updates.wrangler.jsonc` is a separate Worker with the Durable Object `MachineRelay` (within Cloudflare's free tier): the hosted page reads and writes the paired computer's rooms and runs local operations through it. The hosted site requires the relay; without it no rooms are shown.

Deploy the Worker, bind it in your private configuration, then redeploy Pages:

```sh
npx wrangler deploy --config deploy/updates.wrangler.jsonc
```

```json
"durable_objects": {
  "bindings": [
    { "name": "RELAY", "class_name": "MachineRelay", "script_name": "ai-co-discuss-updates" }
  ]
}
```

Deploy the Worker before Pages; in the other order the Pages deployment fails because the bound script does not exist. The relay only carries ciphertext.

Older versions also had the live-update object `DiscussionUpdates` (binding `UPDATES`), now removed: if your private configuration binds `UPDATES`, remove it and redeploy Pages before deploying the relay Worker, or Pages loses its binding when the Worker deletes that object.

### Entry for Hosted Accounts (Optional)

If you use hosting and want hosted accounts' users to sign in from outside without your own domain, also deploy the entry Worker (after the relay, since it uses the relay's Durable Object):

```sh
node scripts/entry_config.mjs
npx wrangler deploy --dry-run --config .wrangler/entry.json
npx wrangler deploy --config .wrangler/entry.json
```

The generator copies the Pages DB binding, including its required database_id, from `.wrangler/deploy/wrangler.jsonc` into the private `.wrangler/entry.json`. Check that the dry run lists the same DB and the RELAY binding before deploying.

It gets its own `workers.dev` address (such as `https://codiscuss-entry.<account-subdomain>.workers.dev`), on a different origin from the online site, so hosted accounts' pages can't reach your paired devices' keys. Put this address in the `vars` of your private configuration and redeploy Pages; the online site then hands it to hosted computers that connect:

```json
"vars": { "ENTRY_URL": "https://codiscuss-entry.<account-subdomain>.workers.dev" }
```

To connect a hosted computer: in the admin panel of your computer (the one that deployed the online site), go to **Overview → This computer → Self-hosted relay**, choose **Generate access code**, fill in the deployment config path and online site address, and generate it (wrangler must be signed in; the code is single-use, and generating a new one voids unused ones). Send it to the hosted computer, paste it under **Overview → This computer → Self-hosted relay → Bind** there, then turn on **Self-hosted relay** under **Sign-in entry → Hosted account entry**; it fetches the entry address and starts what it needs (an enabled Cloudflare Tunnel is unaffected and both can be on; `codiscuss admin entry join <code>` does all of this in one step). Hosted accounts can invite external experts by default: through your own domain when it is on, otherwise the panel binds each account to the online site for you; no access code is needed. The link the panel shows carries the computer's ID (`?m=…`); send it to the users. Their requests reach this computer's sign-in entry through the entry Worker and the relay, while sign-in, sessions and entry protection all stay on the computer. Cloudflare can see this traffic (as with a tunnel on your own domain), and every page request counts against the free Workers quota.

## Troubleshooting

- **`no such table`** — the connected database has no schema yet; check which database your configuration points to.
- **Port already in use** — the service refuses to share a port; choose another one.

## Official share site and website hosting (operators)

Online share links (`share.codiscuss.com`) and “Deploy as website” (`*.bimcanvas.com`) are provided by the operator's official services; neither visitors nor publishers deploy anything. The code and deployment notes for these services are not in this repository.
