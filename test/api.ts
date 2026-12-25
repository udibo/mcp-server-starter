/**
 * A stand-in for your own API, and what yours needs to check: a token of your
 * tenant's bound to the API, sent with a proof from the key it is bound to
 * (DPoP), issued to this MCP server acting for the person, and carrying the
 * permission the route needs. It answers only for the token's organization, by
 * its id and never its slug. Swap the in-memory replay store for one your API's
 * instances share.
 *
 * @module
 */

import { Hono } from "hono";

import { HonoResourceServer } from "@udibo/oauth2/hono/resource-server";
import { InsufficientPermissionsError, MemoryDpopReplayStore } from "@udibo/oauth2/server";
import { JwksTokenReader } from "@udibo/oauth2/server/resource";

/** One task the API answers with. */
export interface Task {
  id: string;
  title: string;
}

/** What {@linkcode createTasksApi} needs. */
export interface TasksApiOptions {
  issuer: string;
  /** The API's identifier under Your APIs, and its tokens' audience. */
  resourceUrl: string;
  /** The MCP server's application: the only party this API lets act for a person. */
  mcpServerClientId: string;
  /** Each organization's open tasks, by organization id. */
  tasks: ReadonlyMap<string, Task[]>;
}

/** Serves `GET {resourceUrl}/tasks` to the MCP server acting for a holder of `tasks:read`. */
export function createTasksApi(options: TasksApiOptions): Hono {
  const { origin, pathname } = new URL(options.resourceUrl);
  const resourceServer = new HonoResourceServer<{ client: { id: string }; user: { id: string } }>({
    origin,
    services: {
      tokenService: new JwksTokenReader({
        issuer: options.issuer,
        audience: options.resourceUrl,
        getClient: (claims) => ({ id: String(claims.client_id) }),
        getUser: (claims) => ({ id: claims.sub }),
      }),
    },
    dpop: { replayStore: new MemoryDpopReplayStore() },
  });
  const app = new Hono();
  app.get(
    `${pathname.replace(/\/$/, "")}/tasks`,
    resourceServer.protect("openid"),
    resourceServer.require({ permission: ["tasks:read"] }),
    (c) => {
      const { actor, authorization, token } = resourceServer.getContext(c);
      if (actor?.client_id !== options.mcpServerClientId || !token.confirmation) {
        return resourceServer.handleAuthError(
          new InsufficientPermissionsError("Requires the MCP server acting for a person"),
        );
      }
      return c.json({ tasks: options.tasks.get(authorization.organization?.id ?? "") ?? [] });
    },
  );
  return app;
}
