import { darkTheme, RainbowKitProvider } from "@rainbow-me/rainbowkit";
import "@rainbow-me/rainbowkit/styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createBrowserRouter, createMemoryRouter, RouterProvider } from "react-router";
import { type Config, WagmiProvider } from "wagmi";
import { ToastProvider } from "../components/ui/overlay";
import { LiveProvider } from "../hooks/live";
import { AuthProvider } from "../lib/auth";
import type { WsClient } from "../lib/ws";
import { arbitrum } from "wagmi/chains";
import { wagmiConfig } from "../lib/wagmi";
import { AnalyticsPage } from "../pages/AnalyticsPage";
import { HistoryPage } from "../pages/HistoryPage";
import { OpportunitiesPage } from "../pages/OpportunitiesPage";
import { OverviewPage } from "../pages/OverviewPage";
import { RouteExplorerPage } from "../pages/RouteExplorerPage";
import { SettingsPage } from "../pages/SettingsPage";
import { StrategiesPage } from "../pages/StrategiesPage";
import { TerminalPage } from "../pages/TerminalPage";
import { Layout } from "./Layout";

/** RainbowKit in the neon-glass theme: cyan accent with dark ink, large radius, app fonts. */
const base = darkTheme({
  accentColor: "#22d3ee",
  accentColorForeground: "#05060f",
  borderRadius: "large",
  overlayBlur: "small",
});
const WALLET_THEME = {
  ...base,
  colors: {
    ...base.colors,
    modalBackground: "#0b0e24",
    modalBorder: "rgba(148, 163, 255, 0.18)",
    connectButtonBackground: "#0e1230",
  },
  fonts: { body: '"Space Grotesk Variable", ui-sans-serif, system-ui, sans-serif' },
  shadows: { ...base.shadows, connectButton: "0 0 24px -6px rgba(34, 211, 238, 0.55)" },
};

const routes = [
  {
    element: <Layout />,
    children: [
      { path: "/", element: <OverviewPage /> },
      { path: "/opportunities", element: <OpportunitiesPage /> },
      { path: "/routes", element: <RouteExplorerPage /> },
      { path: "/routes/:id", element: <RouteExplorerPage /> },
      { path: "/terminal", element: <TerminalPage /> },
      { path: "/strategies", element: <StrategiesPage /> },
      { path: "/history", element: <HistoryPage /> },
      { path: "/analytics", element: <AnalyticsPage /> },
      { path: "/settings", element: <SettingsPage /> },
    ],
  },
];

/** Provider stack (P6.4/P6.5). `config`/`ws`/`initialPath` are injectable for tests (mock connector, fake socket). */
export function App({ initialPath, config, ws }: { initialPath?: string; config?: Config; ws?: WsClient }) {
  const [router] = useState(() =>
    initialPath ? createMemoryRouter(routes, { initialEntries: [initialPath] }) : createBrowserRouter(routes),
  );
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } }),
  );
  return (
    <WagmiProvider config={config ?? wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider theme={WALLET_THEME} initialChain={arbitrum}>
          <AuthProvider>
            <LiveProvider {...(ws ? { client: ws } : {})}>
              <ToastProvider>
                <RouterProvider router={router} />
              </ToastProvider>
            </LiveProvider>
          </AuthProvider>
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
