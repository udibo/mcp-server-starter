# Why mcp-server is built this way

The reasoning behind this starter, kept out of the [README](../README.md) so
that one stays a quickstart. It is yours to keep, rewrite or delete.

## Authentication and limits

An unauthenticated `/mcp` call receives 401 with a `resource_metadata`
challenge. That URL serves RFC 9728 metadata naming **this MCP server** and the
tenant's authorization server. Clients discover the authorization and token
endpoints, then use the manually registered client ID. Dynamic registration is a
separate product decision.

The SDK sends `resource` on both authorization and token requests. Udibo
currently issues the application's registered, fixed audience; that request
parameter does not select or narrow issuance. Register a separate application
for another resource. This starter demonstrates a single fixed audience, not
general RFC 8707 resource selection.

`JwksTokenReader` validates the access token's signature, type, issuer, audience
and expiry locally using the tenant's public JWKS. `HonoResourceServer` requires
`openid` and **an organization** before any MCP method: a token that names none
is refused, because there is no customer to scope the answer to. The token must
also carry the permission of at least one tool.

**Tools are per permission, by construction.** Each POST builds its own MCP
server and registers only the tools whose permission the token carries —
`team_notes` for `notes:read`, `add_team_note` for `notes:write`. `tools/list`
therefore shows exactly what the caller may call, and a call to any other tool
fails because, for that caller, the tool does not exist. Add a tool by adding it
to the tool-permission map in `main.ts` with the permission it needs. Every
organization in your tenant is otherwise admitted, and sees only its own rows.
Scoping uses the organization's **id**, never its slug — a slug is chosen by
whoever creates the organization, so one could spell another's id. Machine
credentials carry no `openid` and cannot use this person-facing tool. Do not
send this resource's token onward to UserInfo or `/api/check`.

Local JWT checks do not perform immediate revocation lookups: access lasts until
token expiry, bounded by the application's access-token lifetime. The server
uses no clock leeway. Keep host clocks synchronized.

Each POST gets a fresh SDK server and transport, with JSON responses and no
server-side session ID. GET streams and session DELETE return 405. The tools
demonstrate neither tenant administration nor resource-level FGA. A note's id is
always the server's, never the caller's: an id a caller could choose would let
them aim a write at a row belonging to another organization. An organization the
server has not seen before gets a welcome note on its first call.
