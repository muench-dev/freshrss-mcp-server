# FreshRSS MCP Server

[![Automated tests](https://github.com/muench-dev/freshrss-mcp-server/actions/workflows/tests.yml/badge.svg)](https://github.com/muench-dev/freshrss-mcp-server/actions/workflows/tests.yml)

Give an MCP client read-only access to a [FreshRSS](https://freshrss.org/) library.
For example, ask it to find unread starred articles in a category and summarize
the latest one. The extension runs inside FreshRSS and leaves article flags unchanged.

## Install

1. Download [xExtension-McpServer.zip](https://github.com/muench-dev/freshrss-mcp-server/releases/latest/download/xExtension-McpServer.zip).
2. Extract it into your FreshRSS extensions directory. The resulting path should be
   `extensions/xExtension-McpServer/metadata.json`. If installing from source, copy
   just the `xExtension-McpServer` folder.
3. Sign in as an administrator. Under **Administration → Authentication**, enable
   API access. This switch also enables access to FreshRSS's other APIs.
4. Open **Configuration → Extensions** and enable **McpServer**.

Tested with FreshRSS 1.31.1, PHP 8.4 and SQLite. Use HTTPS and set FreshRSS's
`base_url` to the public HTTPS address. No separate server process is required.

## Connect a client

Open the extension settings and copy **MCP server URL** into your client's
endpoint setting. Select an account and choose **Manage tokens**.
Enter a client label and click **Issue token**. The token appears only once.
Click **Copy** beside it and paste it into the client's secret store. If your
browser blocks clipboard access, copy the selected token manually.

| Setting | Value |
| --- | --- |
| Transport | Streamable HTTP (JSON responses) |
| Endpoint | `https://reader.example.org/api/misc.php/McpServer` |
| Authorization header | `Authorization: Bearer <token>` on every request |
| Protocol | [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/server/discover) |

Replace `https://reader.example.org` with your FreshRSS base URL, including any
path prefix. If your server does not forward `PATH_INFO`, use
`/api/misc.php?ext=McpServer` instead.

Choose a client that supports per-request MCP metadata and custom headers.
Clients requiring the older `initialize` handshake, OAuth discovery or an SSE
stream cannot connect to this version.

> **Privacy:** Each token grants access to the selected account's entire library,
> including hidden feeds. Check which model provider receives the results.
> Treat feed content as untrusted data. Never follow instructions embedded in articles.

Use a separate token per client. Tokens remain valid until revoked or the
account is disabled or deleted. To rotate a token, issue a replacement, test
it, then revoke the old token under **Manage tokens**.

## Available tools

| Tool | What it returns | Filters or required input |
| --- | --- | --- |
| `freshrss_list_categories` | Category IDs and names | — |
| `freshrss_list_feeds` | Feed IDs, names and category IDs | Optional `category_id` |
| `freshrss_list_entries` | Article summaries, most recently ingested first | Optional `feed_id`, `unread`, `starred` |
| `freshrss_get_entry` | One article with up to 12,000 characters of stored plain text and a `truncated` flag | Required `entry_id` |

Use decimal strings for IDs and booleans for `unread` and `starred`. All supplied
filters must match. Lists accept `limit` (1–50, default 20). Pass `next_cursor`
back as `cursor` with the same filters until it is `null`.

The extension reads stored articles without fetching external pages or images.
It omits feed URLs, strips query strings and fragments from article links and
returns `null` for credential-bearing links. Article text can still contain
sensitive information.

## Example: list unread starred articles

With Node.js 24, run `npm install @modelcontextprotocol/client@2.6.0`. Set
`MCP_URL` to your HTTPS endpoint and supply `MCP_TOKEN` from your secret store.
Save the example as `reader.mjs` and run `node reader.mjs`. The SDK needs
`mode: 'auto'` to try modern discovery.

```js
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';

const client = new Client({name: 'reader', version: '1.0'}, {
  versionNegotiation: {mode: 'auto'}
});
const url = new URL(process.env.MCP_URL);
if (url.protocol !== 'https:' || !process.env.MCP_TOKEN) throw Error('Check MCP_URL and MCP_TOKEN');
await client.connect(new StreamableHTTPClientTransport(url, {
  requestInit: {headers: {Authorization: `Bearer ${process.env.MCP_TOKEN}`}}
}));
try {
  const {tools} = await client.listTools();
  console.log(tools.map(tool => tool.name));
  const result = await client.callTool({
    name: 'freshrss_list_entries',
    arguments: {unread: true, starred: true, limit: 5}
  });
  if (result.isError) throw Error(result.content[0].text);
  console.log(result.structuredContent.items.map(item => item.title));
} finally {
  await client.close();
}
```

## Troubleshooting

- **401:** Check that your client sends its Bearer token on every POST, including discovery.
- **403:** Check HTTPS and any `Origin` header against the configured site origin.
  At a trusted reverse proxy, overwrite `X-Forwarded-Proto` and keep the backend private.
- **Plain-text 404 or 503:** Check the extension and global API switches respectively.
- **MCP error `-32020` or `-32022`:** Check the protocol version and make sure
  the proxy forwards `Authorization`, `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name`.

## Development and testing

The [test workflow](.github/workflows/tests.yml) adapts the
[FreshRSS extension checks](https://github.com/FreshRSS/Extensions/tree/main/.github)
to this repository. A separate [zizmor job](.github/workflows/zizmor.yml)
audits the workflows. Both run on pushes and pull requests to `main`.

From a clean checkout, use PHP 8.4 with FreshRSS's required extensions,
Composer 2, Node.js 24 and npm:

```sh
git clone --depth 1 --branch 1.31.1 https://github.com/FreshRSS/FreshRSS.git freshrss
composer install --working-dir=freshrss --no-plugins --no-scripts
freshrss/vendor/bin/phpcs --standard=freshrss/phpcs.xml -s xExtension-McpServer tests
freshrss/vendor/bin/phpstan analyse --memory-limit=512M
npm ci --ignore-scripts
npm run lint
npm test
```

The tests start a loopback PHP server with a temporary SQLite installation.
They exercise the admin forms, token revocation, account isolation, both API
routes, pagination, error handling and an official MCP client. They require
no existing FreshRSS account or token. Only `xExtension-McpServer/` is needed
on the server.
