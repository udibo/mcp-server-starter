import { z } from "zod";

import { defineTool } from "./define.ts";

const tasks = z.object({ tasks: z.array(z.object({ id: z.string(), title: z.string() })) });

/** Reads the caller's open tasks from your own API, acting for them. */
export const openTasks = defineTool({
  name: "open_tasks",
  permission: "tasks:read",
  callsApi: true,
  title: "Open tasks",
  description: "Read the open tasks of the organization you signed in to.",
  inputSchema: z.object({}),
  outputSchema: tasks,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
  async handler({ callApi }) {
    const response = await callApi("tasks");
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`the API answered GET tasks with ${response.status}`);
    }
    return tasks.parse(await response.json());
  },
});
