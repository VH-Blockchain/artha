/** Single source for navigation + page metadata (BUILD_PLAN §5 Frontend, Phase 6). */
export interface PageMeta {
  path: string;
  title: string;
  task: string;
  summary: string;
}

export const pageMeta = (path: string): PageMeta => PAGES.find((p) => p.path === path)!;

export const PAGES: PageMeta[] = [
  {
    path: "/",
    title: "Overview",
    task: "P6.6",
    summary: "Portfolio and platform activity at a glance.",
  },
  {
    path: "/opportunities",
    title: "Opportunities",
    task: "P6.7",
    summary: "Live, exactly-simulated arbitrage opportunities.",
  },
  {
    path: "/routes",
    title: "Route Explorer",
    task: "P6.8",
    summary: "Visualize the token-swap path of an opportunity.",
  },
  {
    path: "/terminal",
    title: "Trading Terminal",
    task: "P6.9",
    summary: "Simulate and execute a trade from your wallet.",
  },
  {
    path: "/strategies",
    title: "Strategies",
    task: "P6.10",
    summary: "Semi-automated and automated strategies.",
  },
  {
    path: "/history",
    title: "Transaction History",
    task: "P6.11",
    summary: "Every execution with realized results.",
  },
  {
    path: "/analytics",
    title: "Analytics",
    task: "P6.12",
    summary: "Performance over time.",
  },
  {
    path: "/settings",
    title: "Settings",
    task: "P6.13",
    summary: "Wallet, networks and risk configuration.",
  },
];
