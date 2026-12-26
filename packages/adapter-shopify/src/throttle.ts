/**
 * Shopify refuses a call with "Throttled" when the app has spent its query
 * points, which refill every second. A screen that reads a lot waits a little
 * and asks again. A refused call did nothing, so repeating it is safe.
 */

import type { AdminGraphql } from "./setup/runSetup";

const throttled = (e: unknown) => /throttled/i.test(e instanceof Error ? e.message : String(e));

export function patient(graphql: AdminGraphql, tries = 12, waitMs = 2000): AdminGraphql {
  return async (query, variables) => {
    for (let n = 1; ; n++) {
      try {
        return await graphql(query, variables);
      } catch (e) {
        if (n >= tries || !throttled(e)) throw e;
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  };
}
