/**
 * How a tool is declared and how the server registers it. Declare a tool with
 * {@linkcode defineTool} in its own file and add it to `TOOLS` in
 * `tools/mod.ts`; the server offers it only to a caller whose token carries
 * its `permission`.
 *
 * @module
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { z } from "zod";

import type { CallApi } from "../api-client.ts";
import type { ServerLog } from "../log.ts";

/** What a tool's handler knows about the request it answers. */
export interface ToolContext {
  db: NodePgDatabase;
  /** The organization the caller's token names. Scope every statement by it. */
  organizationId: string;
  /** The token's subject: the person the AI client acts for. */
  userId: string;
  /** The application the token was issued to: which AI client is calling. */
  clientId: string;
  /** Calls your own API as this person. Only for a tool that sets `callsApi`. */
  callApi: CallApi;
  /** This request's id, the reference a failed call reports and logs. */
  requestId: string;
  /** Where a failure the caller is not told about is logged. */
  log: ServerLog;
}

/**
 * One tool. `inputSchema` validates the arguments before `handler` runs, and
 * `handler` returns what `outputSchema` describes. Throw a {@linkcode ToolError}
 * for a failure the caller should read; any other error reaches the caller
 * only as a reference to this request's log line.
 */
export interface ToolDefinition<Input extends z.ZodObject, Output extends z.ZodObject> {
  name: string;
  /** The permission a token must carry for this tool to exist for it. */
  permission: string;
  /** Set when the handler uses `callApi`, so the tool is offered only once `API_RESOURCE_URL` is set. */
  callsApi?: true;
  title: string;
  description: string;
  inputSchema: Input;
  outputSchema: Output;
  annotations: ToolAnnotations;
  handler(context: ToolContext, args: z.output<Input>): Promise<z.input<Output>>;
}

/** A tool as `TOOLS` holds it, whatever its schemas. */
export type Tool = ToolDefinition<z.ZodObject, z.ZodObject>;

/** Declares a tool, checking its handler against its own schemas. */
export function defineTool<Input extends z.ZodObject, Output extends z.ZodObject>(
  tool: ToolDefinition<Input, Output>,
): Tool {
  return tool;
}

/**
 * A failure whose message is written for the caller and returned to it
 * unchanged. Never put anything in the message the caller may not read.
 */
export class ToolError extends Error {
  override name = "ToolError";
}

function failed(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Registers `tool` on `server` for one request. A {@linkcode ToolError}
 * becomes an error result carrying its message; any other error is logged
 * with the request's id, tool, organization, subject and root cause (never the
 * arguments) and answered with a generic message naming that id.
 */
export function registerTool(server: McpServer, tool: Tool, context: ToolContext): void {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: tool.annotations,
    },
    async (args: Record<string, unknown>): Promise<CallToolResult> => {
      try {
        const structuredContent: Record<string, unknown> = await tool.handler(context, args);
        return {
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          structuredContent,
        };
      } catch (error) {
        if (error instanceof ToolError) return failed(error.message);
        context.log.error("tool call failed", error, {
          requestId: context.requestId,
          tool: tool.name,
          organizationId: context.organizationId,
          sub: context.userId,
        });
        return failed(`The tool failed. Reference: ${context.requestId}`);
      }
    },
  );
}
