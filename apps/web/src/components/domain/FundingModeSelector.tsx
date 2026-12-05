import {
  type ExecutionMode,
  FUNDING_CARDS,
  FUNDING_REASON_COPY,
  type FundingMode,
  fillCopy,
  fundingAllowed,
} from "@arb/shared";

/**
 * Funding mode cards (docs/ux/capital-modes.md §3–§4, §7). Unavailable options stay visible, disabled, with the
 * reason, so users learn why. Availability comes from the simulate API's fundingOptions; nothing is guessed.
 */
export interface FundingOptionView {
  mode: FundingMode;
  available: boolean;
  reason?: string | undefined;
  fee?: string | undefined;
  gasOverhead?: string | undefined;
}

const MODES: FundingMode[] = ["USER", "INTERNAL", "FLASH_BALANCER", "FLASH_AAVE"];

export function FundingModeSelector({
  value,
  onChange,
  options,
  execution,
  values,
}: {
  value: FundingMode;
  onChange: (m: FundingMode) => void;
  options?: FundingOptionView[] | undefined;
  execution: ExecutionMode;
  values: Record<string, string>;
}) {
  return (
    <fieldset className="grid gap-3 md:grid-cols-2">
      <legend className="mb-3 text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">
        Where does the capital come from?
      </legend>
      {MODES.map((mode) => {
        const card = FUNDING_CARDS[mode];
        const combo = fundingAllowed(execution, mode);
        const opt = options?.find((o) => o.mode === mode);
        const reason = !combo.ok
          ? combo.reason
          : opt && !opt.available
            ? fillCopy(FUNDING_REASON_COPY[opt.reason ?? ""] ?? opt.reason ?? "Unavailable", values)
            : null;
        const disabled = reason !== null;
        const v = {
          ...values,
          flashFee: opt?.fee ?? values["flashFee"] ?? "?",
          flashGasOverhead: opt?.gasOverhead ? `${opt.gasOverhead} gas` : "?",
        };
        return (
          <label
            key={mode}
            className={`glass block rounded-2xl p-4 transition duration-200 ${value === mode ? "border-accent/70 bg-accent/[0.07] shadow-[0_0_36px_-10px_rgb(34_211_238_/_0.6)]" : ""} ${disabled ? "cursor-not-allowed opacity-55" : "glass-hover cursor-pointer"}`}
          >
            <div className="flex items-start gap-3">
              <input
                type="radio"
                name="funding"
                className="mt-1 accent-cyan-400"
                checked={value === mode}
                disabled={disabled}
                onChange={() => onChange(mode)}
                aria-describedby={`fund-${mode}`}
              />
              <div id={`fund-${mode}`} className="space-y-1 text-sm">
                <div className="font-semibold">
                  <span aria-hidden>{card.icon} </span>
                  {card.title}
                </div>
                <p className="text-muted">{fillCopy(card.oneLiner, v)}</p>
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
                  <dt className="text-muted">You provide</dt>
                  <dd>{fillCopy(card.youProvide, v)}</dd>
                  <dt className="text-muted">You approve</dt>
                  <dd>{fillCopy(card.youApprove, v)}</dd>
                  <dt className="text-muted">If it fails</dt>
                  <dd>{fillCopy(card.ifItFails, v)}</dd>
                  <dt className="text-muted">Fees</dt>
                  <dd>{fillCopy(card.fees, v)}</dd>
                </dl>
                {card.extraNote && <p className="text-xs text-muted">{fillCopy(card.extraNote, v)}</p>}
                {reason && (
                  <p role="note" className="text-xs font-medium text-warn">
                    {reason}
                  </p>
                )}
              </div>
            </div>
          </label>
        );
      })}
    </fieldset>
  );
}
