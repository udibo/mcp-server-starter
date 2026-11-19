import { expect, it } from "vitest";

import { requestTimeoutServerOptions } from "./request-timeout.ts";

it("rounds up the interval for checking incomplete requests within a short deadline", () => {
  expect(requestTimeoutServerOptions(401).connectionsCheckingInterval).toBe(41);
});
