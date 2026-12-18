import { unconfirmedToClose } from "@zei-ops/core";
import { closeRequests, openRequests, type AdminGraphql } from "@zei-ops/adapter-shopify";
import { assertWritableStore } from "./zei.server";

/** Request form config from the deployment's environment. */
export const requestConfig = {
  /** Days after which an unconfirmed (description-only) request closes on its own (Q2). Default 45. */
  closeAfterDays: () => {
    const days = Number(process.env.ZEI_OPS_REQUEST_CLOSE_DAYS || 45);
    if (!Number.isInteger(days) || days < 1) throw new Error(`ZEI_OPS_REQUEST_CLOSE_DAYS must be a whole number, 1 or more`);
    return days;
  },
};

/** The nightly close of unconfirmed requests (Q2). Confirmed requests are never closed here. */
export async function closeUnconfirmedRequests(shop: string, graphql: AdminGraphql, now = new Date()) {
  assertWritableStore(shop);
  const due = unconfirmedToClose(await openRequests(graphql), now, requestConfig.closeAfterDays());
  return closeRequests(graphql, due.map((r) => r.handle));
}
