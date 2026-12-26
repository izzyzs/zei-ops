import type { OrderAsk } from "./routes/app.order-api";

/** The app looked at the request and said no, so nothing was written. Any other failure may have been half way. */
export class Refused extends Error {}

/** Asks the server for something from a Build order page. App Bridge adds the sign-in token. */
export async function askOrders<T>(ask: OrderAsk): Promise<T> {
  let body: ({ ok: true } & T) | { ok: false; refused?: boolean; error: string };
  try {
    const res = await fetch("/app/order-api", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ask) });
    body = await res.json();
  } catch {
    throw new Error("No answer from the app. Check the connection and try again.");
  }
  if (!body.ok) throw new (body.refused ? Refused : Error)(body.error ?? "That didn't work. Try again.");
  return body;
}

/**
 * Saves an order. When an earlier save failed, it may still have been written
 * (a lost answer looks the same), so that same save is sent again first: if
 * it is there, the app finds it, and the newer one then goes on top of it
 * instead of becoming a second order.
 */
export function orderSaver<O extends { handle: string; version: string | null }>(send: (order: O) => Promise<{ handle: string; version: string }>) {
  let failed: O | null = null;
  return async (order: O) => {
    let next = order;
    if (failed) {
      const first = await send(failed).catch((e) => {
        if (e instanceof Refused) return null; // it never arrived
        throw e;
      });
      failed = null;
      if (first) next = { ...order, ...first };
    }
    try {
      return await send(next);
    } catch (e) {
      if (!(e instanceof Refused)) failed = next;
      throw e;
    }
  };
}
