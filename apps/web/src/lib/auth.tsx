import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useAccount, useChainId, useSignMessage } from "wagmi";
import { createSiweMessage } from "viem/siwe";
import { NonceResponseSchema, type Session, SessionSchema } from "@arb/shared";
import { api, authToken, refreshSession } from "./api";

/**
 * Session (P6.4 + ADR-009): Sign-In with Ethereum. Connecting a wallet is NOT signing in: the user signs an
 * EIP-4361 message (no transaction, no gas). The access token stays in memory; a page reload restores the
 * session from the httpOnly refresh cookie. Switching wallet accounts signs the old session out.
 */
interface AuthState {
  session: Session | null;
  signingIn: boolean;
  error: string | null;
  signIn: () => Promise<boolean>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const { address, status } = useAccount();
  const chainId = useChainId();
  const { signMessageAsync } = useSignMessage();
  const [session, setSession] = useState<Session | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Restore from the refresh cookie once.
  useEffect(() => {
    void refreshSession((body) => {
      const s = SessionSchema.safeParse(body);
      if (s.success) setSession(s.data);
    });
  }, []);

  // Token cleared anywhere (logout, failed refresh, account switch) → no session.
  useEffect(
    () =>
      authToken.subscribe((t) => {
        if (!t) setSession(null);
      }),
    [],
  );
  // A different wallet means a different user: drop the token (the subscription drops the session). Only a
  // *confirmed* state counts: on page load wagmi is briefly "reconnecting" with no address, which must not sign out.
  const mismatch =
    !!session && status === "connected" && !!address && address.toLowerCase() !== session.user.address.toLowerCase();
  useEffect(() => {
    if (mismatch) authToken.set(null);
  }, [mismatch]);
  // An explicit disconnect (connected → disconnected) ends the session too.
  const prevStatus = useRef(status);
  useEffect(() => {
    if (prevStatus.current === "connected" && status === "disconnected") authToken.set(null);
    prevStatus.current = status;
  }, [status]);

  const signIn = useCallback(async () => {
    if (!address) return false;
    setSigningIn(true);
    setError(null);
    try {
      const { nonce } = await api.get("/auth/nonce", NonceResponseSchema);
      const message = createSiweMessage({
        address,
        chainId,
        domain: location.host, // must equal the API's SIWE_DOMAIN (default 127.0.0.1:5173; in development localhost/[::1] also match)
        uri: location.origin,
        nonce,
        version: "1",
        issuedAt: new Date(),
        statement: "Sign in to Artha. This is not a transaction and costs no gas.",
      });
      const signature = await signMessageAsync({ message });
      const s = await api.post("/auth/verify", SessionSchema, { message, signature });
      authToken.set(s.accessToken);
      setSession(s);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(/rejected|denied/i.test(msg) ? "Signature rejected in your wallet." : msg.split("\n")[0]!);
      return false;
    } finally {
      setSigningIn(false);
    }
  }, [address, chainId, signMessageAsync]);

  const signOut = useCallback(async () => {
    await fetch(`${import.meta.env.VITE_API_URL ?? ""}/api/v1/auth/logout`, {
      method: "POST",
      credentials: "include",
    }).catch(() => undefined);
    authToken.set(null);
  }, []);

  const current = mismatch ? null : session;
  const value = useMemo(
    () => ({ session: current, signingIn, error, signIn, signOut }),
    [current, signingIn, error, signIn, signOut],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth outside AuthProvider");
  return ctx;
}
