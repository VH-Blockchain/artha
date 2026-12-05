import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes } from "react";
import { useId } from "react";
import { ChevronDown, ExternalLink as ExternalIcon } from "lucide-react";

/** Design system primitives (P6.1), "neon glass" theme: tokens and effects live in index.css. */
export function Card({
  title,
  actions,
  children,
  className = "",
  hover = false,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** Lift + neon edge on hover (for clickable or highlight cards). */
  hover?: boolean;
}) {
  return (
    <section className={`glass relative rounded-2xl p-5 ${hover ? "glass-hover" : ""} ${className}`}>
      {(title || actions) && (
        <header className="mb-4 flex items-center justify-between gap-3">
          {title && (
            <h2 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.18em] text-muted">
              <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-accent shadow-[0_0_10px_#22d3ee]" />
              {title}
            </h2>
          )}
          {actions}
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: "good" | "bad" | "warn";
}) {
  const color =
    tone === "good"
      ? "text-good text-glow-good"
      : tone === "bad"
        ? "text-bad text-glow-bad"
        : tone === "warn"
          ? "text-warn"
          : "text-slate-50";
  return (
    <div className="glass glass-hover group relative overflow-hidden rounded-2xl p-5">
      {/* neon edge that brightens on hover */}
      <span
        aria-hidden
        className="pointer-events-none absolute inset-x-6 top-0 h-px bg-gradient-to-r from-transparent via-accent/70 to-transparent opacity-50 transition group-hover:opacity-100"
      />
      <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">{label}</div>
      <div
        className={`mt-2 font-mono text-[clamp(1.15rem,1.7vw,1.65rem)] font-semibold tracking-tight tabular-nums ${color}`}
      >
        {value}
      </div>
      {hint && <div className="mt-1.5 text-xs text-muted">{hint}</div>}
    </div>
  );
}

type Variant = "primary" | "secondary" | "danger" | "ghost";
const VARIANTS: Record<Variant, string> = {
  primary: "btn-neon",
  secondary: "glass text-slate-100 hover:border-accent/40 hover:text-white",
  danger: "btn-danger hover:brightness-110",
  ghost: "text-muted hover:bg-white/5 hover:text-slate-100",
};

export function Button({
  variant = "primary",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return (
    <button
      type="button"
      className={`focus-neon inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold tracking-wide transition duration-200 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-45 disabled:shadow-none ${VARIANTS[variant]} ${className}`}
      {...props}
    />
  );
}

export function Field({
  label,
  error,
  hint,
  children,
}: {
  label: string;
  error?: string | undefined;
  hint?: ReactNode;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-muted">
        {label}
      </label>
      {children(id)}
      {hint && !error && <p className="text-xs text-muted">{hint}</p>}
      {error && (
        <p role="alert" className="text-xs font-medium text-bad">
          {error}
        </p>
      )}
    </div>
  );
}

const inputCls =
  "w-full rounded-xl border border-line bg-[rgb(8_10_26_/_0.75)] px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-muted/70 shadow-[inset_0_1px_0_rgb(255_255_255_/_0.04)] transition focus:border-accent/70 focus:outline-none focus:shadow-[0_0_0_4px_rgb(34_211_238_/_0.15)]";
export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`${inputCls} ${props.className ?? ""}`} />;
}
export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={`relative block ${props.className?.match(/\bw-\S+/)?.[0] ?? ""}`}>
      <select {...props} className={`${inputCls} appearance-none pr-9 ${props.className ?? ""}`} />
      <ChevronDown
        aria-hidden
        className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
      />
    </span>
  );
}

export function Tabs<T extends string>({
  value,
  onChange,
  items,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  items: Array<{ value: T; label: string }>;
  label: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="glass inline-flex rounded-xl p-1">
      {items.map((it) => (
        <button
          key={it.value}
          type="button"
          role="tab"
          aria-selected={value === it.value}
          onClick={() => onChange(it.value)}
          className={`focus-neon rounded-lg px-3.5 py-1.5 text-sm font-semibold transition ${value === it.value ? "btn-neon" : "text-muted hover:text-slate-100"}`}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="glass relative overflow-hidden rounded-2xl border-dashed p-10 text-center">
      <div
        aria-hidden
        className="mx-auto mb-4 h-12 w-12 rounded-full bg-gradient-to-br from-accent/30 to-accent-2/30 shadow-[0_0_40px_rgb(34_211_238_/_0.35)]"
      />
      <p className="text-base font-semibold text-slate-100">{title}</p>
      {children && <div className="mt-2 text-sm text-muted">{children}</div>}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-gradient text-3xl font-bold tracking-tight md:text-4xl">{title}</h1>
        {subtitle && <p className="mt-2 text-[15px] text-muted">{subtitle}</p>}
      </div>
      {actions}
    </header>
  );
}

export function Stepper({ steps, current, failed }: { steps: string[]; current: number; failed?: boolean }) {
  return (
    <ol className="flex flex-wrap items-center gap-2" aria-label="Progress">
      {steps.map((s, i) => {
        const state = i < current ? "done" : i === current ? (failed ? "failed" : "active") : "todo";
        const cls =
          state === "done"
            ? "border-good/40 bg-good/10 text-good shadow-[0_0_16px_rgb(52_245_164_/_0.25)]"
            : state === "active"
              ? "border-accent/50 bg-accent/10 text-accent shadow-[0_0_18px_rgb(34_211_238_/_0.35)]"
              : state === "failed"
                ? "border-bad/40 bg-bad/10 text-bad"
                : "border-line bg-white/[0.03] text-muted";
        return (
          <li key={s} className="flex items-center gap-2" aria-current={state === "active" ? "step" : undefined}>
            <span className={`rounded-full border px-3.5 py-1 text-xs font-semibold ${cls}`}>
              {state === "done" ? "✓ " : state === "failed" ? "✕ " : `${i + 1}. `}
              {s}
            </span>
            {i < steps.length - 1 && (
              <span aria-hidden className="h-px w-6 bg-gradient-to-r from-accent/50 to-accent-2/50" />
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function ExternalLink({ href, children }: { href: string | null; children: ReactNode }) {
  if (!href) return <>{children}</>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="focus-neon inline-flex items-center gap-1 text-accent underline-offset-4 hover:underline hover:text-glow-accent"
    >
      {children}
      <ExternalIcon aria-hidden className="h-3.5 w-3.5" />
    </a>
  );
}
