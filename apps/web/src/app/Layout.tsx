import {
  Activity,
  ArrowLeftRight,
  BarChart3,
  Bot,
  History,
  LayoutDashboard,
  Route as RouteIcon,
  Settings,
  type LucideIcon,
} from "lucide-react";
import { NavLink, Outlet, useLocation } from "react-router";
import { DemoBanner } from "../components/DemoBanner";
import { WalletBar } from "../components/domain/WalletBar";
import { PAGES } from "../lib/pages";

const ICONS: Record<string, LucideIcon> = {
  "/": LayoutDashboard,
  "/opportunities": Activity,
  "/routes": RouteIcon,
  "/terminal": ArrowLeftRight,
  "/strategies": Bot,
  "/history": History,
  "/analytics": BarChart3,
  "/settings": Settings,
};

export function Layout() {
  const location = useLocation();
  return (
    <div className="flex h-full flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-lg focus:px-3 focus:py-2 btn-neon"
      >
        Skip to content
      </a>
      <DemoBanner />
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Main" className="glass relative z-10 flex w-64 shrink-0 flex-col border-y-0 border-l-0 p-4">
          <div className="mb-8 flex items-center gap-3 px-1 pt-1">
            <img
              src="/artha-mark.svg"
              alt=""
              className="h-12 w-12 drop-shadow-[0_0_14px_rgb(247_192_74_/_0.55)] transition duration-500 hover:rotate-[-6deg] hover:scale-105"
            />
            <div className="leading-tight">
              <div className="wordmark-gold font-brand text-2xl font-bold tracking-[0.18em]">ARTHA</div>
              <div className="mt-0.5 whitespace-nowrap text-[9px] font-semibold uppercase tracking-[0.2em] text-gold/90">
                Intelligent Arbitrage
              </div>
            </div>
          </div>
          <ul className="space-y-1.5">
            {PAGES.map((p) => {
              const Icon = ICONS[p.path] ?? LayoutDashboard;
              return (
                <li key={p.path}>
                  <NavLink
                    to={p.path}
                    end={p.path === "/"}
                    className={({ isActive }) =>
                      `focus-neon group relative flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition ${
                        isActive
                          ? "bg-gradient-to-r from-accent/20 via-accent-2/10 to-transparent text-white shadow-[inset_0_0_0_1px_rgb(34_211_238_/_0.25)]"
                          : "text-muted hover:bg-white/[0.04] hover:text-slate-100"
                      }`
                    }
                  >
                    {({ isActive }) => (
                      <>
                        {isActive && (
                          <span
                            aria-hidden
                            className="absolute left-0 top-1/2 h-6 w-1 -translate-y-1/2 rounded-r-full bg-gradient-to-b from-accent to-accent-2 shadow-[0_0_14px_#22d3ee]"
                          />
                        )}
                        <Icon
                          aria-hidden
                          className={`h-[18px] w-[18px] transition ${isActive ? "text-accent drop-shadow-[0_0_6px_#22d3ee]" : "group-hover:text-accent"}`}
                        />
                        {p.title}
                      </>
                    )}
                  </NavLink>
                </li>
              );
            })}
          </ul>
          <div className="mt-auto rounded-xl border border-line bg-white/[0.03] p-3 text-xs text-muted">
            <div className="mb-1 font-semibold text-slate-200">Non-custodial</div>
            Your keys stay in your wallet. Profit is never guaranteed.
          </div>
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="glass sticky top-0 z-20 border-x-0 border-t-0 px-8 py-3">
            <WalletBar />
          </header>
          <main id="main" className="min-w-0 flex-1 overflow-y-auto px-8 py-8">
            {/* keyed by route: every page enters with a soft fade-up */}
            <div key={location.pathname} className="mx-auto max-w-[1500px] animate-fade-up">
              <Outlet />
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}
