import { useEffect, useState } from "react";

/** Current time, re-rendering every `ms` (ages, staleness, expiry). Keeps Date.now() out of render. */
export function useNow(ms = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
