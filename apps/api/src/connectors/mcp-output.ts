// What an MCP tool's result gives a teammate. Servers mostly send their result as
// text holding JSON (often JSON of a JSON string); passed on as text, it reached
// the teammate escaped twice over. JSON text comes back as the value it holds.
// Shared with the runner, which reads the answers that go through storage.
export { mcpAnswer, mcpOutput, parsedText, type McpToolResult } from '@brigade/contracts'
