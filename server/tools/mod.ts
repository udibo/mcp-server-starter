/**
 * Every tool this server can offer. A caller sees exactly the tools whose
 * permission its token carries (and a tool that calls your API only once one
 * is configured), so a tool is added here and nowhere else.
 *
 * @module
 */

import { addTeamNote } from "./add-team-note.ts";
import type { Tool } from "./define.ts";
import { openTasks } from "./open-tasks.ts";
import { teamNotes } from "./team-notes.ts";

/** The tools, in the order `tools/list` offers them. */
export const TOOLS: readonly Tool[] = [teamNotes, addTeamNote, openTasks];
