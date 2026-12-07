# @arb/web: trading dashboard

React 19 + Vite 8 + Tailwind 4, wagmi 2 + RainbowKit 2, React Query 5, React Router 7, TanStack Table/Virtual,
Recharts, React Flow. It talks only to the API (REST + `/ws`) and the user's wallet, and imports only
`@arb/shared` (Zod contract, capital-mode copy) and `@arb/contracts-sdk` (ABIs). Server packages are lint-blocked.

```bash
pnpm --filter @arb/web dev        # http://127.0.0.1:5173 (proxies /api and /ws to API_PORT)
pnpm --filter @arb/web test       # Vitest + RTL + MSW + wagmi mock connector, no network
pnpm --filter @arb/web build && pnpm --filter @arb/web preview
```

## Pages

| Route | Page | Needs sign-in |
|---|---|---|
| `/` | Overview: balances, volume, REALIZED profit, opportunities, trades, health | for personal figures |
| `/opportunities` | Live table (WS), filters, age/expiry | no |
| `/routes/:id` | Route graph, hops, profit waterfall | no |
| `/terminal?opportunity=<id>` | Simulate → review → approve (exact) → sign → track | yes |
| `/strategies` | Wizard, on-chain operator authorization, start/stop, emergency stop | yes |
| `/history` | Executions with REALIZED results, CSV export | yes |
| `/analytics` | Profit/gas over time, DEX & strategy performance, distribution | yes |
| `/settings` | Wallet, networks + custom RPC, defaults, executor controls, notifications, API keys | partly |

## Rules this app keeps

- **Amounts are strings.** Raw base units are formatted with `formatUnits` and parsed with `parseUnits`
  (`src/lib/format.ts`, `src/lib/forms.ts`). Floats appear only in chart geometry, marked `float-ok`.
- **Every profit figure carries its kind**: ESTIMATED, SIMULATED, REALIZED or 🧪 DEMO (`ResultKindBadge`).
  Demo rows can't be traded and the DEMO MODE banner is global.
- **Connecting is not signing in.** SIWE (`src/lib/auth.tsx`) proves wallet ownership. The access token
  lives in memory only, and the httpOnly refresh cookie restores the session on reload. Switching accounts or
  disconnecting ends the session.
- **The wallet signs every manual trade.** The Terminal sends the API's `txRequest` unchanged after showing
  minimum profit, deadline, worst case and the disclaimer. A stale simulation (older than 30 s, edited inputs,
  or an expired opportunity) can't be signed. Approvals are for the exact amount; unlimited needs an explicit
  warning confirmation.
- **No secrets in `VITE_*`.** Custom RPC URLs entered in Settings stay in this browser's localStorage.

## Environment

| Variable | Purpose |
|---|---|
| `VITE_API_URL` | API origin. Empty = same origin through the Vite proxy (also used to derive the WS URL) |
| `VITE_WALLETCONNECT_PROJECT_ID` | Enables WalletConnect/Coinbase etc. in RainbowKit. Without it, browser (injected) wallets only |

The API's `SIWE_DOMAIN`/`SIWE_URI` must match the host serving this app (defaults: `127.0.0.1:5173`). In development the API treats `localhost`, `127.0.0.1` and `[::1]` as the same host, so either name works.
Local forks: set `EXECUTOR_FACTORY_<chainId>` on the API so `/networks` returns your deployed factory.

## Tests

`src/test/msw.ts` is the API. `src/test/chain.ts` is an in-memory JSON-RPC node: wagmi reads (multicall3
included), the mock connector's `eth_sendTransaction`, receipts and `eth_sign`. `src/test/render.tsx` builds
a wagmi config with the mock connector. Every API response passes through the real Zod schemas.
`terminal.test.tsx` drives a full manual execution: simulate → exact approval → sign → confirmed/reverted.
