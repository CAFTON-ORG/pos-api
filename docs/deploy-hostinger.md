# Deploying to the Hostinger VPS

`.github/workflows/deploy-vps.yml` ("Deploy to Hostinger VPS") deploys the API to a Hostinger VPS on every push to `main`, and by hand from Actions → Deploy to Hostinger VPS → Run workflow.

1. **CI**: the jobs in `ci.yml` (type-check, migrations, tests, Docker build). Nothing deploys unless they pass.
2. **Image**: builds the `Dockerfile` and pushes it to `ghcr.io/cafton-org/pos-api`, tagged `sha-<commit>` (and `latest` on `main`).
3. **Deploy** (GitHub environment `production`, the same one `production.yml` sends to Render):
   - builds `.env` from the environment's secrets and variables, without printing any value;
   - copies `.env`, `deploy/docker-compose.yml` and `deploy/remote-deploy.sh` to the VPS over SSH;
   - the script pulls that exact image (with the job's own short-lived token), starts it with Docker Compose and waits for `GET /api/health`;
   - if the new version isn't healthy within 5 minutes, it prints the API's last log lines, puts the previous files and image back, and the run fails.

The container runs `prisma migrate deploy` before the server starts (see the `Dockerfile`), so every deploy migrates. A rollback doesn't undo a migration that already ran.

Everything below is a one-time setup. Commands assume Ubuntu 24.04 and a deploy user named `deploy`; change the names if you like, and use the same ones in GitHub.

## Checklist

On the VPS:

- [ ] Ubuntu 24.04 LTS, updated, with your own (non-root) sudo user
- [ ] Docker Engine with the Compose plugin **2.30 or newer**
- [ ] A `deploy` user in the `docker` group
- [ ] The app directory `/opt/pos-api`, owned by `deploy`
- [ ] The deploy SSH public key in `/home/deploy/.ssh/authorized_keys`
- [ ] Firewall: SSH, 80 and 443 open, nothing else (ufw and Hostinger's panel firewall)
- [ ] Nginx as the reverse proxy for your API domain, with HTTPS (certbot) and WebSocket upgrade for Socket.IO
- [ ] A DNS `A` record for the API domain pointing at the VPS's IP
- [ ] Backups for the Postgres data (if Postgres runs on the VPS)

In GitHub (CAFTON-ORG/pos-api → Settings → Environments → `production`, the environment that already holds the API's env vars for Render):

- [ ] Secret `VPS_SSH_KEY` and variables `VPS_HOST`, `VPS_USER`, `VPS_SSH_KNOWN_HOSTS`
- [ ] Optional variables: `VPS_SSH_PORT`, `VPS_APP_DIR`, `VPS_API_PORT`, `VPS_RUN_REDIS`, `VPS_RUN_POSTGRES`
- [ ] Every env var the API needs (the `.env` table below); most are already there for Render
- [ ] `VPS_DATABASE_URL` and `VPS_REDIS_HOST` (and the other Redis settings) when the VPS needs different values from Render's, for example because Render's are internal addresses
- [ ] Recommended: a deployment branch rule so only `main` can deploy, and required reviewers if you want to approve each deploy

## 1. The VPS

In Hostinger's hPanel, pick the Ubuntu 24.04 template for the VPS (an Ubuntu template with Docker already installed also works; check the Compose version below). The VPS page shows its IP address and the root SSH login.

Sign in as root once, update, and make your own sudo user:

```bash
apt update && apt upgrade -y
adduser felix && usermod -aG sudo felix   # any name
```

### Docker Engine and Compose

Docker's own apt repository (Ubuntu's `docker.io` package can be too old for Compose 2.30):

```bash
sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
docker compose version   # must be 2.30 or newer
```

Compose 2.30 is needed because `.env` is read in raw mode: a secret with `$`, quotes or `#` in it arrives exactly as typed.

### The deploy user and app directory

```bash
sudo adduser --disabled-password --gecos "" deploy
sudo usermod -aG docker deploy
sudo install -d -o deploy -g deploy -m 750 /opt/pos-api
```

Being in the `docker` group is as powerful as root on that machine, so keep this key only in GitHub.

### The SSH key GitHub uses

On your own computer, make a key pair just for this (no passphrase, since Actions can't type one):

```bash
ssh-keygen -t ed25519 -C "github-actions pos-api" -f pos-api-deploy -N ""
```

- `pos-api-deploy` (the private key, the whole file including the BEGIN/END lines) → GitHub secret `VPS_SSH_KEY`.
- `pos-api-deploy.pub` → on the VPS:

```bash
sudo install -d -o deploy -g deploy -m 700 /home/deploy/.ssh
sudo tee -a /home/deploy/.ssh/authorized_keys < pos-api-deploy.pub   # or paste the line in
sudo chown deploy:deploy /home/deploy/.ssh/authorized_keys
sudo chmod 600 /home/deploy/.ssh/authorized_keys
```

Then delete the private key from your computer once it's in GitHub.

Test it: `ssh -i pos-api-deploy deploy@<VPS IP> docker compose version`.

### The VPS's host key (`VPS_SSH_KNOWN_HOSTS`)

The workflow only connects to a server whose host key you pinned, so nobody can stand in for the VPS. On your computer:

```bash
ssh-keyscan -p 22 <VPS IP or host name>
```

Check it's really your VPS: compare with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` run on the VPS (same fingerprint as `ssh-keyscan ... | ssh-keygen -lf -`). Paste all the lines `ssh-keyscan` printed into the variable `VPS_SSH_KNOWN_HOSTS`. Use exactly the host name or IP you put in `VPS_HOST`; if you reinstall the VPS, its host key changes and this needs updating.

### Firewall

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

If you turned on the firewall in Hostinger's hPanel for this VPS, allow 22, 80 and 443 there too. The API listens on `127.0.0.1:10000` only, and Postgres and Redis aren't published at all, so none of them need a rule.

Optional hardening once the key works: `PasswordAuthentication no` and `PermitRootLogin no` in `/etc/ssh/sshd_config`, then `sudo systemctl restart ssh`. If you move SSH to another port, set `VPS_SSH_PORT` and scan that port for `VPS_SSH_KNOWN_HOSTS`.

### Nginx and HTTPS

Point a DNS `A` record (for example `api.your-domain.com`) at the VPS's IP first, then:

```bash
sudo apt-get install -y nginx certbot python3-certbot-nginx
sudo tee /etc/nginx/sites-available/pos-api > /dev/null <<'EOF'
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      close;
}

server {
  listen 80;
  server_name api.your-domain.com;

  # Photos go straight to R2, so request bodies are small.
  client_max_body_size 2m;

  location / {
    proxy_pass http://127.0.0.1:10000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # Socket.IO (realtime updates)
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 75s;
  }
}
EOF
sudo ln -s /etc/nginx/sites-available/pos-api /etc/nginx/sites-enabled/pos-api
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d api.your-domain.com
```

The API trusts one proxy hop (`app.set("trust proxy", 1)` in `src/app.ts`), which is Nginx. If you also put Cloudflare's proxy in front, that's two hops and the setting needs changing.

### Postgres and Redis

By default the VPS uses the same `DATABASE_URL` and Redis settings as Render, from the `production` environment. Each can run on the VPS instead, on its own, in a container (services `postgres` and `redis` in `deploy/docker-compose.yml`, data in Docker volumes, neither published outside the VPS).

**Redis on the VPS** (`VPS_RUN_REDIS` = `true`):

- Variable `VPS_RUN_REDIS`: `true`
- Variable `VPS_REDIS_HOST`: `redis`
- Leave `REDIS_HOST`, `REDIS_PORT` and `REDIS_PASSWORD` as they are: Render keeps using them. `REDIS_PASSWORD` and `REDIS_USERNAME` are left out of the VPS's `.env`, since its Redis is reachable only from the API's container and has no password.

**Postgres on the VPS** (`VPS_RUN_POSTGRES` = `true`):

- Secret `VPS_POSTGRES_PASSWORD`: letters and digits only, so it needs no escaping in the URL. Optional variables `VPS_POSTGRES_USER` and `VPS_POSTGRES_DB` (default `postgres`).
- Secret `VPS_DATABASE_URL`: `postgresql://<user>:<password>@postgres:5432/<db>`, with the same values.
- Postgres reads its user and password only when the volume is first created; changing them later doesn't change the database.

**A database that stays on Render**: Render's *internal* addresses (a host like `dpg-…-a` with nothing after it, or `red-…`) only work inside Render. Give the VPS the *external* one instead, from the database's Connect menu on Render: secret `VPS_DATABASE_URL` (add `?sslmode=require` at the end if it isn't there), and allow the VPS's IP under that database's Access Control on Render.

**Backups**: a nightly dump on the VPS, copied off the machine, plus Hostinger's VPS snapshots. For example, as `deploy`:

```bash
cd /opt/pos-api && docker compose --env-file compose.env --profile postgres exec -T postgres \
  sh -c 'pg_dump -U "${POSTGRES_USER:-postgres}" -Fc "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"' > ~/pos-$(date +%F).dump
```

**Moving data from Render**: dump with Render's external database URL (`pg_dump -Fc "<external URL>" > render.dump`), copy it to the VPS, then after the first deploy:

```bash
cd /opt/pos-api && docker compose --env-file compose.env --profile postgres exec -T postgres \
  sh -c 'pg_restore -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}" --clean --if-exists --no-owner' < render.dump
```

The seed scripts (`yarn db:seed` and the others) need dev dependencies, which the production image doesn't have. Run them from a checkout of this repo with `DATABASE_URL` pointed at the VPS database (for example through an SSH tunnel to a port you publish on `127.0.0.1` for the occasion).

## 2. GitHub

### Environment `production`

The deploy reads the same environment as `production.yml` (Settings → Environments → `production`), so the API's env vars are kept in one place for Render and the VPS.

What keeps the two apart:

- `production.yml` never sends a name that starts with `VPS_` to Render, so the SSH key and the other VPS settings stay in GitHub.
- The workflow lists each key it writes to `.env` by name (step "Build the .env" in `deploy-vps.yml`), so nothing else in `production` reaches the VPS.
- For the database, Redis and `JOBS_ENABLED` keys, `VPS_<NAME>` wins over `<NAME>` on the VPS, so it can differ from Render's. The Postgres settings for the VPS are `VPS_POSTGRES_*` only.

One thing this can't separate: any workflow that uses `production` could read every secret in it. The VPS deploy only reads the names it lists, and `production.yml` hands `VPS_SSH_KEY` to nothing, but anyone who can change a workflow on a branch that's allowed to deploy could change that. A deployment branch rule limiting `production` to `main` keeps that to reviewed code.

Recommended under "Deployment branches and tags": only `main`.

### Deploy settings

| Name | Type | Required | Value |
|---|---|---|---|
| `VPS_SSH_KEY` | secret | yes | Private key of the deploy key pair |
| `VPS_HOST` | variable | yes | The VPS's IP address or host name |
| `VPS_USER` | variable | yes | `deploy` |
| `VPS_SSH_KNOWN_HOSTS` | variable | yes | Output of `ssh-keyscan` for `VPS_HOST` |
| `VPS_SSH_PORT` | variable | no | SSH port, default `22` |
| `VPS_APP_DIR` | variable | no | Default `/opt/pos-api` |
| `VPS_API_PORT` | variable | no | Port on the VPS's loopback that Nginx proxies to, default `10000` |
| `VPS_RUN_REDIS` | variable | no | `true` runs Redis on the VPS; default `false` |
| `VPS_RUN_POSTGRES` | variable | no | `true` runs Postgres on the VPS; default `false` |
| `VPS_DATABASE_URL`, `VPS_REDIS_PASSWORD` | secret | no | Used on the VPS in place of the same name without `VPS_` |
| `VPS_REDIS_HOST`, `VPS_REDIS_PORT`, `VPS_REDIS_USERNAME`, `VPS_JOBS_ENABLED` | variable | no | Same |
| `VPS_POSTGRES_PASSWORD` (secret), `VPS_POSTGRES_USER`, `VPS_POSTGRES_DB` (variables) | | with `VPS_RUN_POSTGRES=true` | Postgres on the VPS |

None of the `VPS_` names go to Render.

### The API's env vars (go into `.env`)

These are the keys the workflow writes to `/opt/pos-api/.env` (mode 600), one `KEY=value` per line. Ones left empty are left out. The workflow reads each from the type in the table, so add it as that type. A value can't contain a line break or point at `localhost` (inside the container that's the container itself). The container always listens on 10000, so `PORT` isn't written. To add a key the API starts reading, add a line for it to the step's `env` and its name to `keys` in the same step.

| Name | Type | Required | Notes |
|---|---|---|---|
| `DATABASE_URL` | secret | yes | See Postgres above |
| `REDIS_HOST` | variable | yes | Render's; on the VPS `VPS_REDIS_HOST` (`redis` when it runs there) wins |
| `REDIS_PORT` | variable | no | Default 6379 |
| `REDIS_PASSWORD` | secret | no | Only for a Redis elsewhere |
| `REDIS_USERNAME` | variable | no | Default `default` |
| `POSTGRES_PASSWORD` | secret | when `VPS_RUN_POSTGRES` is true | Set as `VPS_POSTGRES_PASSWORD`; letters and digits |
| `POSTGRES_USER`, `POSTGRES_DB` | variable | no | Set as `VPS_POSTGRES_USER`, `VPS_POSTGRES_DB`; default `postgres` |
| `ACCESS_TOKEN_SECRET` | secret | yes | `node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"` |
| `REFRESH_TOKEN_SECRET` | secret | yes | Same, a different value |
| `ACCESS_TOKEN_EXPIRY`, `REFRESH_TOKEN_EXPIRY` | variable | no | Default `15m`, `7d` |
| `CORS_ORIGIN` | variable | yes | Web app origin(s), comma-separated, e.g. `https://pos.your-domain.com` |
| `WEB_APP_URL` | variable | yes in practice | Base URL for invite links in emails |
| `GOOGLE_CLIENT_IDS` | variable | for Google sign-in | Comma-separated OAuth client IDs |
| `GOOGLE_ALLOWED_HD` | variable | no | Restrict Google sign-in to one Workspace domain |
| `MAILER_TRANSPORT_HOST`, `MAILER_TRANSPORT_PORT`, `MAILER_TRANSPORT_SECURE`, `MAILER_EMAIL`, `MAILER_FROM_NAME` | variable | for email | Invites and password reset codes |
| `MAILER_PASSWORD` | secret | for email | |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_PUBLIC_BASE_URL` | variable | for photos | All of the R2 ones set → uploads on |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | secret | for photos | |
| `R2_ENDPOINT` | variable | no | Only for another S3-compatible store |
| `JOBS_ENABLED`, `JOBS_TIMEZONE`, `STORE_TIMEZONE` | variable | no | Defaults `true`, `Asia/Manila`, `Asia/Manila` |
| `PLATFORM_ADMIN_TOKEN_EXPIRY` | variable | no | Default `12h` |
| `CONTACT_EMAIL` | variable | no | Where pos-web's contact form goes |
| `TERMS_VERSION` | variable | no | Defaults to the current terms date |
| `MIGRATE_ON_START` | variable | no | `false` only if migrations run elsewhere |

Only the seed scripts read `STORE_NAME`, `ADMIN_*`, `DEMO_PASSWORD`, `PLATFORM_ADMIN_EMAIL/PASSWORD/NAME`, `SEED_USER_*` and `TEST_DATABASE_URL`; the running API doesn't need them. `NODE_ENV` is set to `production` by the compose file.

The deploy fails before touching the VPS if `DATABASE_URL`, `REDIS_HOST`, `ACCESS_TOKEN_SECRET`, `REFRESH_TOKEN_SECRET` or `CORS_ORIGIN` (and `VPS_POSTGRES_PASSWORD` when Postgres runs on the VPS) is missing. The run's log lists the names that went into `.env`, never the values.

### The image on ghcr.io

The first run creates the private package `ghcr.io/cafton-org/pos-api`, linked to this repository, and the VPS pulls it with each run's own token, so nothing to set up. If the push is refused, check the organization's Settings → Packages (members may need to be allowed to create packages), or the package's settings → Manage Actions access → add `pos-api` with write access.

## 3. First deploy and everyday use

After the branch is merged: Actions → Deploy to Hostinger VPS → Run workflow (or push to `main`). Then `curl https://api.your-domain.com/api/health` should answer `{"status":"ok","db":"ok","redis":"ok"}`.

On the VPS, as `deploy`, in `/opt/pos-api` (`--profile redis` and `--profile postgres` for the ones that run there):

```bash
docker compose --env-file compose.env --profile redis ps          # what's running
docker compose --env-file compose.env --profile redis logs -f api # the API's logs
docker compose --env-file compose.env --profile redis restart api
```

- **Change an env var**: change it in the `production` environment, then run this workflow again (and `production.yml` for Render). Editing `.env` on the VPS by hand lasts only until the next deploy.
- **Go back to an earlier version**: open that commit's run of this workflow and re-run its "Deploy to the VPS" job; it deploys the image that run built.

## While Render is still running

`ci.yml`, `production.yml` and Render's own auto-deploy keep working as before, so a push to `main` deploys to both until you turn Render's auto-deploy off. While both share one database, both run migrations against it on deploy (harmless: the second is a no-op), and both run the nightly jobs, so set `VPS_JOBS_ENABLED=false` on one of them until Render is switched off. With Redis on the VPS, Render and the VPS don't share invites, reset codes or sign-out markers, so keep pos-web pointed at one of them. If the VPS runs its own Postgres, the two have separate data: which one people use depends on the API URL pos-web points at. Each push to `main` also runs CI twice (once in CI, once as the first stage here).
