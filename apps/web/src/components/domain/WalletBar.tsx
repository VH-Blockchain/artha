import { ConnectButton } from "@rainbow-me/rainbowkit";
import { getAddress } from "viem";
import { useAccount, useChainId, useConfig, useSwitchChain } from "wagmi";
import { useNetworks } from "../../hooks/queries";
import { useLive } from "../../hooks/live";
import { useAuth } from "../../lib/auth";
import { shortAddress } from "../../lib/format";
import { Button } from "../ui/primitives";

/** Header: live status, wallet connect (RainbowKit), SIWE sign-in, and an unsupported-network prompt (P6.4). */
export function WalletBar() {
  const { isConnected } = useAccount();
  const chainId = useChainId();
  const { switchChain, isPending: switching } = useSwitchChain();
  // The app's default network: the first configured chain (Arbitrum One, lib/wagmi.ts CHAINS).
  const home = useConfig().chains[0];
  const networks = useNetworks();
  const { session, signIn, signOut, signingIn, error } = useAuth();
  const { status } = useLive();
  const supported = networks.data?.items.some((n) => n.chainId === chainId && (n.verified || n.isLocal)) ?? true;

  return (
    <div className="flex flex-wrap items-center justify-end gap-3">
      <span
        className="inline-flex items-center gap-2 rounded-full border border-line bg-white/[0.03] px-3 py-1 font-mono text-[11px] uppercase tracking-wider text-muted"
        title="Live updates (WebSocket)"
      >
        <span
          aria-hidden
          className={`h-2 w-2 rounded-full ${status === "open" ? "animate-pulse-glow bg-good" : status === "connecting" ? "bg-warn" : "bg-bad"}`}
        />
        {status === "open" ? "Live" : status === "connecting" ? "Connecting…" : "Offline"}
      </span>
      {isConnected && !supported && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-1.5 text-sm text-warn"
        >
          Unsupported network.
          <Button variant="secondary" disabled={switching} onClick={() => switchChain({ chainId: home.id })}>
            Switch to {home.name}
          </Button>
        </div>
      )}
      {isConnected && !session && (
        <Button
          onClick={() => void signIn()}
          disabled={signingIn}
          title="Sign a message to prove wallet ownership. No transaction, no gas."
        >
          {signingIn ? "Check your wallet…" : "Sign in"}
        </Button>
      )}
      {session && (
        <span className="flex items-center gap-2 text-sm">
          <span className="rounded-full border border-good/40 bg-good/10 px-3 py-1 font-mono text-[11px] font-semibold text-good shadow-[0_0_14px_rgb(52_245_164_/_0.2)]">
            Signed in {shortAddress(getAddress(session.user.address))}
          </span>
          {session.user.role === "ADMIN" && (
            <span className="rounded-full bg-accent/20 px-2 py-0.5 text-xs font-semibold text-accent">ADMIN</span>
          )}
          <Button variant="ghost" onClick={() => void signOut()}>
            Sign out
          </Button>
        </span>
      )}
      {error && (
        <span role="alert" className="text-xs text-bad">
          {error}
        </span>
      )}
      <ConnectButton showBalance={false} chainStatus="icon" accountStatus="address" />
    </div>
  );
}

/** Pages that need a session show this instead of failing requests. */
export function SignInRequired({ what }: { what: string }) {
  const { isConnected } = useAccount();
  const { signIn, signingIn } = useAuth();
  return (
    <div className="glass rounded-2xl p-10 text-center">
      <p className="text-gradient text-lg font-semibold">Sign in to see {what}.</p>
      <p className="mt-1 text-sm text-muted">
        {isConnected
          ? "Signing proves you own this wallet. It is not a transaction and costs no gas."
          : "Connect a wallet first (top right)."}
      </p>
      {isConnected && (
        <Button className="mt-4" onClick={() => void signIn()} disabled={signingIn}>
          {signingIn ? "Check your wallet…" : "Sign in with Ethereum"}
        </Button>
      )}
    </div>
  );
}
