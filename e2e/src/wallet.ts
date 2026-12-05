/**
 * Injected test wallet (P7.1 step 1): an EIP-1193 `window.ethereum` that forwards to anvil, whose dev
 * accounts are unlocked, so anvil itself signs personal_sign (SIWE) and eth_sendTransaction. No key ever
 * exists in the test. `window.__e2eBeforeSend(tx)`, when the test exposes it, runs before a transaction is
 * forwarded: that is where the revert variant front-runs the user.
 */
export function injectedWalletScript(opts: { rpcUrl: string; account: string; chainId: number }): string {
  return `(() => {
  const RPC = ${JSON.stringify(opts.rpcUrl)};
  const ACCOUNT = ${JSON.stringify(opts.account)};
  const CHAIN = "0x" + (${opts.chainId}).toString(16);
  const listeners = {};
  // Like a real wallet: no accounts until the user approves a connection, remembered per site.
  const KEY = "e2e-wallet-authorized";
  let authorized = localStorage.getItem(KEY) === "1";
  const authorize = () => { authorized = true; localStorage.setItem(KEY, "1"); };
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: params || [] }) });
    const body = await res.json();
    if (body.error) { const e = new Error(body.error.message); e.code = body.error.code; e.data = body.error.data; throw e; }
    return body.result;
  };
  const provider = {
    isMetaMask: false,
    isE2EWallet: true,
    on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return provider; },
    removeListener(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); return provider; },
    async request({ method, params }) {
      console.info("[e2e-wallet]", method);
      switch (method) {
        case "eth_requestAccounts":
          authorize();
          return [ACCOUNT];
        case "eth_accounts":
          return authorized ? [ACCOUNT] : [];
        case "eth_chainId":
          return CHAIN;
        case "net_version":
          return String(${opts.chainId});
        case "wallet_switchEthereumChain":
          if (params && params[0] && params[0].chainId.toLowerCase() === CHAIN) return null;
          throw Object.assign(new Error("Unrecognized chain"), { code: 4902 });
        case "wallet_addEthereumChain":
        case "wallet_watchAsset":
          return null;
        case "wallet_requestPermissions":
        case "wallet_getPermissions":
          if (method === "wallet_requestPermissions") authorize();
          return authorized ? [{ parentCapability: "eth_accounts" }] : [];
        case "wallet_revokePermissions":
          authorized = false;
          localStorage.removeItem(KEY);
          return null;
        case "eth_sendTransaction":
          if (typeof window.__e2eBeforeSend === "function") await window.__e2eBeforeSend(params[0]);
          return rpc(method, params);
        default:
          return rpc(method, params);
      }
    },
  };
  window.ethereum = provider;
})();`;
}
