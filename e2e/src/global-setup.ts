/* oxlint-disable no-console -- test harness output */
import { startStack } from "./stack.ts";

/** Starts the stack once; the returned function is Playwright's global teardown. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const stack = await startStack((m) => console.log(`[stack] ${m}`));
  return () => stack.stop();
}
