const env = (k: string) => (process.env[k] ?? "").trim();

type CheckOutcome = { products: number; mismatches: number; unitsBooked: number } | { error: string };

/**
 * Reports a nightly check to the dead-man's-switch URL (ZEI_OPS_HEALTHCHECK_URL):
 * success when it found no mismatch, `/fail` with a summary otherwise. The
 * service alerts the owner on a fail, or when no report arrives on schedule.
 * A report that can't be sent never fails the check itself.
 */
export async function reportCheck(outcome: CheckOutcome): Promise<"sent" | "off" | "failed"> {
  const url = env("ZEI_OPS_HEALTHCHECK_URL").replace(/\/+$/, "");
  if (!url) return "off";
  const ok = !("error" in outcome) && outcome.mismatches === 0;
  const body =
    "error" in outcome
      ? `Nightly check failed: ${outcome.error}`
      : `Nightly check: ${outcome.products} products checked, ${outcome.mismatches} mismatches, ${outcome.unitsBooked} units booked as unexplained.`;
  try {
    const res = await fetch(ok ? url : `${url}/fail`, { method: "POST", body, signal: AbortSignal.timeout(10_000) });
    return res.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}
