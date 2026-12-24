// Connects to a running gateway, lists every tool and checks that the list is
// exactly the ten slskd_ tools. With SMOKE_CALL=slskd_status it also calls that
// tool and prints its answer. Prints the tool count; exits 1 on any failure.
// The client token comes from the environment, never argv, so it stays out of
// ps; without GATEWAY_TOKEN it connects with no token (and should be refused).
//   GATEWAY_TOKEN=… node scripts/smoke-client.ts http://127.0.0.1:8001/mcp
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { TOOL_NAMES } from '../src/mcp.ts';

const url = process.argv[2] ?? 'http://127.0.0.1:8001/mcp';
const token = process.env.GATEWAY_TOKEN;
const requestInit = token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } };
const client = new Client({ name: 'slskd-mcp-nas-smoke', version: '0.0.0' });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit }));
} catch (error) {
  console.error(`smoke client: could not connect: ${(error as Error).message}`);
  process.exit(1);
}

const names: string[] = [];
let cursor: string | undefined;
do {
  const page = await client.listTools(cursor === undefined ? {} : { cursor });
  names.push(...page.tools.map((tool) => tool.name));
  cursor = page.nextCursor;
} while (cursor !== undefined);

if (names.join(' ') !== TOOL_NAMES.join(' ')) {
  console.error(`expected ${TOOL_NAMES.join(' ')}, got ${names.join(' ')}`);
  process.exit(1);
}

const call = process.env.SMOKE_CALL;
if (call !== undefined) {
  const result = await client.callTool({ name: call, arguments: {} });
  const text = (result.content as { type: string; text: string }[])[0]?.text ?? '';
  if (result.isError) {
    console.error(`${call} failed: ${text}`);
    process.exit(1);
  }
  console.error(text);
}
await client.close();
console.log(`${names.length} tools listed: ${names.join(' ')}`);
