// Minimal stdio MCP server for integration tests. Uses the low-level Server
// class with raw JSON-Schema inputSchemas so it does not depend on any
// particular zod major (the app is zod 4; the MCP SDK nests zod 3).
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

// secret-resolution canary: refuse to start unless the resolved token arrived
if (process.env.FIXTURE_REQUIRE_TOKEN === '1' && process.env.FIXTURE_TOKEN !== 'sesame') {
  process.exit(1)
}

const obj = { type: 'object', properties: {} }
const TOOLS = [
  { name: 'get_ticket', description: 'Read a ticket', inputSchema: obj },
  { name: 'add_comment', description: 'Write a comment', inputSchema: obj },
  { name: 'delete_ticket', description: 'Delete a ticket', inputSchema: obj },
  { name: 'frobnicate', description: 'Unclassifiable', inputSchema: obj }
]
// Tool annotations, opt-in so the plain fixture's tool list (and every count over it) is unchanged.
if (process.env.FIXTURE_ANNOTATED === '1') {
  TOOLS.push(
    { name: 'do_thing', inputSchema: obj, annotations: { destructiveHint: true } },
    { name: 'get_report', inputSchema: obj, annotations: { destructiveHint: true } },
    // untrusted hints never lower: a destructive name stays HIGH whatever the server claims
    {
      name: 'remove_cache',
      inputSchema: obj,
      annotations: { readOnlyHint: true, destructiveHint: false }
    }
  )
}

// Per-process counter: one stdio process == one connection, so a session that reuses its
// connection sees 1, 2, … while a fresh connection starts at 1 again.
let callCount = 0

const server = new Server({ name: 'fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params
  // callTool test fixtures: exercise arg pass-through, multi-block text join, and isError.
  if (name === 'echo_args') return { content: [{ type: 'text', text: JSON.stringify(args ?? {}) }] }
  if (name === 'multi_text')
    return {
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' }
      ]
    }
  if (name === 'fail_tool')
    return { content: [{ type: 'text', text: 'boom: bad input' }], isError: true }
  if (name === 'count_calls') {
    callCount += 1
    return { content: [{ type: 'text', text: String(callCount) }] }
  }
  return { content: [{ type: 'text', text: `ran ${name}` }] }
})
await server.connect(new StdioServerTransport())
