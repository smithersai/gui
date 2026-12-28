/** The Smithers plugin: worktrees, sandboxes, CI and watching, as one MCP server that any client can use. */
import { tools as ci } from "./ci.ts"
import { serve } from "./mcp.ts"
import { page } from "./pages.ts"
import { tools as sandboxes } from "./sandboxes.ts"
import { tools as watch } from "./watch.ts"
import { tools as worktrees } from "./worktrees.ts"

await serve({ name: "smithers", title: "Smithers", version: "1.0.0" }, [...worktrees, ...sandboxes, ...ci, ...watch], page)
