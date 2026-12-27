// Only for a named local stdio service selected by harness/local-mcp.ts. The CLI
// still owns this pipe and the server inherits exactly the environment it supplied.
import { serveMcpLazily } from './lazy-mcp.js'

const [dir, identity, command, ...args] = process.argv.slice(2)
if (!dir || !identity || !command || !args.length)
  throw new Error('Missing local MCP launch parameters')
const service = serveMcpLazily({
  dir,
  identity,
  command,
  args,
  onExit: (code) => process.exit(code),
})
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => service.stop(signal))
