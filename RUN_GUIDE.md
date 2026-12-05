# Artha: Run Guide (staging server)

Simple, copy-paste steps to put Artha on a Linux staging server (Ubuntu 22.04/24.04).
Artha has three parts: the **API** (Fastify, port 4000), the **worker** (background jobs), and the **web**
dashboard (static files). Nginx serves the web, proxies `/api` + `/ws` to the API, and terminates HTTPS.

```
browser ──HTTPS──▶ nginx ──┬── /            → apps/web/dist (static)
                           ├── /api, /docs  → API 127.0.0.1:4000
                           └── /ws          → API 127.0.0.1:4000 (WebSocket)
                API + worker ──▶ PostgreSQL 16 + Redis 7 + chain RPCs
```

## 1. Install prerequisites

```bash
sudo apt update && sudo apt install -y git nginx postgresql redis-server certbot python3-certbot-nginx
# Node 24 (via nvm) + pnpm 9.15.9 + pm2
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && source ~/.bashrc
nvm install 24
corepack enable && corepack prepare pnpm@9.15.9 --activate
npm install -g pm2
```

Create the database (pick your own strong password):

```bash
sudo -u postgres psql -c "CREATE USER artha WITH PASSWORD 'CHANGE_ME';"
sudo -u postgres psql -c "CREATE DATABASE artha OWNER artha;"
```

## 2. Get the code and install

```bash
git clone <your-repo-url> artha && cd artha
pnpm install --frozen-lockfile        # also generates the Prisma client
```

Foundry/Hardhat are **not** needed on the server: contract ABIs ship in `packages/contracts-sdk/src/generated`.

## 3. Configure `.env`

```bash
cp .env.example .env && chmod 600 .env
openssl rand -base64 48               # use the output as JWT_SECRET
```

Edit `.env`. These are the values that differ from local development (replace `staging.example.com`):

```dotenv
NODE_ENV=production
APP_ENV=staging
DEMO_MODE=false                       # true only if you want labelled demo data on staging
LOG_LEVEL=info

API_HOST=127.0.0.1                    # nginx is the only public entry point
API_PORT=4000
CORS_ORIGINS=https://staging.example.com

DATABASE_URL=postgresql://artha:CHANGE_ME@127.0.0.1:5432/artha
REDIS_URL=redis://127.0.0.1:6379

JWT_SECRET=<output of openssl above>  # required in staging, ≥ 32 chars
SIWE_DOMAIN=staging.example.com       # must equal the host users open, or wallet sign-in fails
SIWE_URI=https://staging.example.com

RPC_URLS_42161=https://arb1.arbitrum.io/rpc                  # Arbitrum One (use a paid RPC for real load)
RPC_URLS_4663=https://rpc.mainnet.chain.robinhood.com        # Robinhood Chain

OPERATOR_KEY_SOURCE=kms               # never env-dev-only outside development/test (refused at startup)
OPERATOR_PRIVATE_KEY=                 # must stay EMPTY on staging

VITE_API_URL=                         # empty = same origin through nginx (recommended)
VITE_WALLETCONNECT_PROJECT_ID=<your Reown project id>
```

Rules the app enforces at startup (it refuses to start otherwise): `JWT_SECRET` and `DATABASE_URL` are required;
`OPERATOR_PRIVATE_KEY` is not allowed. Never put a secret in a `VITE_*` variable: those are baked into the public
browser bundle. Full reference: `docs/setup/environment.md`.

Optional check: `pnpm preflight`. It also checks local-dev tools, so on a server the Foundry/anvil and
"Local chain" lines will fail and can be ignored; Postgres, Redis, RPC and env lines must pass.

## 4. Database

```bash
pnpm db:migrate                       # apply migrations (safe to re-run)
pnpm db:seed                          # networks, DEXes and tokens from packages/config/networks
# pnpm db:seed:demo                   # optional, only with DEMO_MODE=true
```

## 5. Build the dashboard

```bash
pnpm --filter @arb/web build          # output: apps/web/dist
```

Re-run this whenever a `VITE_*` value changes: they are fixed at build time.

## 6. Start the API and worker (pm2)

```bash
pm2 start "pnpm --filter @arb/api start"    --name artha-api
pm2 start "pnpm --filter @arb/worker start" --name artha-worker
pm2 save && pm2 startup               # run the command it prints, so they restart after a reboot
curl -s http://127.0.0.1:4000/api/v1/health    # expect a JSON health report
```

Logs: `pm2 logs artha-api`, `pm2 logs artha-worker`.

## 7. Nginx + HTTPS

`/etc/nginx/sites-available/artha` (replace the domain and the path to the repo):

```nginx
server {
    listen 80;
    server_name staging.example.com;

    root /home/ubuntu/artha/apps/web/dist;
    index index.html;

    location / {
        try_files $uri /index.html;          # single-page app routing
    }
    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
    }
    location ~ ^/(api|docs)/ {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
    location /ws {
        proxy_pass http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/artha /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d staging.example.com   # HTTPS is required: auth cookies are Secure-only
```

Make sure the nginx user can read `apps/web/dist` (e.g. `chmod o+x` on the home folders in the path).

Open `https://staging.example.com`, connect a wallet, and sign in.

## 8. Update to a new version

```bash
cd ~/artha && git pull
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm --filter @arb/web build
pm2 restart artha-api artha-worker
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| API exits at start with an env error | The message names the variable; fix `.env`, then `pm2 restart artha-api` |
| Wallet sign-in fails | `SIWE_DOMAIN`/`SIWE_URI` must match the URL in the browser, and the site must be HTTPS |
| Browser shows CORS errors | Add the exact site origin to `CORS_ORIGINS` (only needed if `VITE_API_URL` points elsewhere) |
| Dashboard loads but live updates stop | The nginx `/ws` block (Upgrade headers) is missing |
| Refresh on a sub-page gives 404 | `try_files $uri /index.html;` is missing |
| No opportunities show up | Check that `RPC_URLS_*` are reachable, `pnpm db:seed` ran, and `pm2 logs artha-worker` |

Contract deployment is separate from running the app: see `docs/runbooks/mainnet-deploy.md`.
