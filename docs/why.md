# Why mcp-server is built this way

The reasoning behind this starter, kept out of the [README](../README.md) so
that one stays a quickstart. It is yours to keep, rewrite or delete.

## Authentication and limits

An unauthenticated `/mcp` call receives 401 with a `resource_metadata`
challenge. That URL serves RFC 9728 metadata naming **this MCP server** and the
tenant's authorization server. Clients discover the authorization and token
endpoints, then use the manually registered client ID. Dynamic registration is a
separate product decision.

The SDK sends `resource` on both authorization and token requests. Udibo issues
the application's registered, fixed audience; that request parameter does not
select or narrow issuance. Register a separate application for another resource.
This starter demonstrates a single fixed audience, not general RFC 8707 resource
selection.

`JwksTokenReader` validates the access token's signature, type, issuer, audience
and expiry locally using the tenant's public JWKS. `HonoResourceServer` requires
`openid` and **an organization** before any MCP method: a token that names none
is refused, because there is no customer to scope the answer to. Its refusal
says how to name one, because the person it reaches is usually a member of
several organizations whose client did not choose. The token must also carry the
permission of at least one tool.

## Tools are per permission, by construction

Each POST builds its own MCP server and registers only the tools whose
permission the token carries — `team_notes` for `notes:read`, `add_team_note`
for `notes:write`. `tools/list` therefore shows exactly what the caller may
call, and a call to any other tool fails because, for that caller, the tool does
not exist.

A tool is declared once, with `defineTool` in its own file under `tools/`, and
listed in `TOOLS` in `tools/mod.ts`. Its permission sits beside its name, and
the server reads both from there: the registration loop offers a tool only when
the token carries its permission, and the "at least one tool" check is computed
from the same list. There is no second place to forget. The suite's table test
walks `TOOLS` and checks that a caller holding one permission is offered exactly
the tools that need it, so a tool you add is covered the day you add it.

Every organization in your tenant is otherwise admitted, and sees only its own
rows. Scoping uses the organization's **id**, never its slug — a slug is chosen
by whoever creates the organization, so one could spell another's id. Machine
credentials carry no `openid` and cannot use this person-facing tool. Do not
send this resource's token onward to UserInfo or `/api/check`.

## Data

A note's id is always the server's, never the caller's: an id a caller could
choose would let them aim a write at a row belonging to another organization.
Each note a tool writes records the token's subject (`createdBy`) and the
application it was issued to (`clientId`), so you can answer which person,
through which AI client, wrote it.

Tools marked read-only write nothing. Some clients approve a read-only tool
without asking, so a read that writes — even a welcome row on first contact — is
a write the person never approved. The demo's example notes come from
`db/seed.ts` instead.

`team_notes` returns a page at a time, oldest first: `limit` notes (50 unless
the caller asks for up to 200) and a `nextCursor` when more remain. A tool's
answer goes into a model's context, so an unbounded list stops working once an
organization has enough rows. The cursor is the last note's id, looked up inside
the caller's organization: another organization's note id is refused exactly
like one that never existed, so a cursor reveals nothing about anyone else's
rows. The cursor only moves where a page starts. Every page, the first and each
one after it, still filters by the caller's organization. A cursor found inside
the organization does not make that filter redundant: without it, a page would
list every other organization's notes written after that position.

## Errors and logs

A tool that fails for a reason the caller should read throws `ToolError`; its
message goes back unchanged. Any other failure answers
`The tool failed. Reference: <request id>` and nothing else. The MCP SDK would
otherwise send the error's message to the client, and a database error's message
carries the query it ran and the values it bound. The cause goes to stderr as
one JSON line with that request id, the tool, the organization and the person,
and the root cause only: never a wrapping error's message, and never the tool's
arguments. Requests are logged without their query values.

`/mcp` refuses a body over 1 MiB with 413 before anything reads it. That limit
comes before authentication deliberately: the resource server looks for a token
in a form-encoded body when there is no `Authorization` header, so a limit
placed after it would let an unauthenticated caller make the server read a body
of any size.

## Host, Origin and probes

Every path but two is refused unless its Host is this server's, which stops a
DNS-rebinding page from reaching the server through a name it controls.
`/healthz` and `/readyz` answer first, for any Host and any Origin, because a
platform's probe addresses the container by its own IP. Neither reads a token
nor returns data; `/readyz` runs `select 1` so a probe sees the database too.

Every other path but one refuses a request whose Origin is not this server's
own, including `Origin: null`. The exception is the metadata document, which
answers any Origin with `Access-Control-Allow-Origin: *`. It is public by
design: it names this server and its tenant, reads no cookie or token, and
answers every caller the same, so reading it from another origin reveals nothing
a direct request does not. A browser-based client needs it to start discovery;
`/mcp` itself still refuses a foreign Origin, so cross-origin browser clients
cannot call tools.

## Revocation

Local JWT checks do not perform immediate revocation lookups: a person you
remove from an organization, or whose role you change, keeps what their token
says until it expires. The window is the MCP client application's **access token
lifetime** in your tenant. Set it as short as your customers' clients tolerate —
a shorter lifetime means more refreshes, a longer one a longer window — and tell
your customers what it is. A token minted after the change carries it. The
server uses no clock leeway; keep host clocks synchronized.

Validating each request with the tenant instead (`IntrospectionTokenReader` in
`@udibo/oauth2/server/resource`) is not an option for this server today: a Udibo
Identity tenant answers introspection only for a confidential application asking
about its own tokens, and these tokens belong to the MCP client's public
application.

## Transport

Each POST gets a fresh SDK server and transport, with JSON responses and no
server-side session ID. GET streams and session DELETE return 405. The tools
demonstrate neither tenant administration nor resource-level FGA.
