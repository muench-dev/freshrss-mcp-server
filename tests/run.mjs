import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';

const tmp = mkdtempSync(`${tmpdir()}/mcp-test-`);
const data = `${tmp}/data`;
const env = {...process.env, DATA_PATH: data, THIRDPARTY_EXTENSIONS_PATH: process.cwd()};
const password = randomBytes(18).toString('hex');
const php = (...args) => execFileSync('php', args, {env, input: password, encoding: 'utf8'});
const cli = (command, ...args) => php(`freshrss/cli/${command}.php`, ...args);
const create = user => cli('create-user', '--user', user, '--no-default-feeds', '--password-file', '-');
const settings = (api, extension) => php('-r', `require 'freshrss/cli/_cli.php';
	$c = FreshRSS_Context::systemConf(); $c->api_enabled = ${api}; $c->extensions_enabled = ['McpServer' => ${extension}]; $c->save();`);
const enabled = value => php('-r', `require 'freshrss/cli/_cli.php'; cliInitUser('alice');
	$c = FreshRSS_Context::userConf(); $c->enabled = ${value}; $c->save();`);
let requests = 0;
const trap = createServer((_, res) => { requests++; res.end(); });
const forwarded = {'X-Forwarded-Proto': 'https'};
const config = '/i/?c=extension&a=configure&e=McpServer';
const publicUrl = 'https://reader.example.org/reader';
const endpoint = '/api/misc.php/McpServer';
const fallback = '/api/misc.php?ext=McpServer';
const version = '2026-07-28';
let base, server, log = '';

async function login(username) {
	const jar = new Map();
	let csrf;
	async function page(path, form) {
		const response = await fetch(base + path, {
			headers: {...forwarded, cookie: [...jar].map(([key, value]) => `${key}=${value}`).join('; ')},
			body: form && new URLSearchParams({_csrf: csrf, ...form}), method: form ? 'POST' : 'GET', redirect: 'manual'
		});
		for (const cookie of response.headers.getSetCookie()) {
			const [key, value] = cookie.split(';')[0].split('=');
			jar.set(key, value);
		}
		const html = await response.text();
		csrf = html.match(/name="_csrf" value="([^"]+)"/)?.[1] ?? csrf;
		return {html, status: response.status};
	}
	const path = '/i/?c=auth&a=login';
	await page(path);
	assert.ok(csrf, 'login CSRF token');
	assert.ok([302, 303].includes((await page(path, {username, passwordPlain: password})).status), 'login redirect');
	await page('/i/?c=extension');
	return {page, cookie: [...jar].map(([key, value]) => `${key}=${value}`).join('; ')};
}

async function rpc(token, method = 'server/discover', params = {}, options = {}) {
	const v = options.version ?? version;
	const body = {jsonrpc: '2.0', id: 'check', method, params: {...params, _meta: {
		'io.modelcontextprotocol/protocolVersion': v, 'io.modelcontextprotocol/clientCapabilities': {}
	}}};
	const response = await fetch(base + (options.path ?? endpoint), {
		method: options.get ? 'GET' : 'POST',
		headers: {...forwarded, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
			'MCP-Protocol-Version': v, 'Mcp-Method': method, ...(params.name && {'Mcp-Name': params.name}),
			...(token && {Authorization: `Bearer ${token}`}), ...options.headers},
		body: options.get ? undefined : options.body ?? JSON.stringify(body)
	});
	const text = await response.text();
	assert.equal(response.status, options.status ?? 200, `${method}: HTTP ${response.status} ${text.slice(0, 100)}`);
	if (options.core) return;
	assert.match(response.headers.get('cache-control') ?? '', /no-store/);
	if (response.status === 401) assert.match(response.headers.get('www-authenticate'), /^Bearer/);
	if (!text) {
		assert.ok(!options.code && options.status >= 400, 'expected a JSON-RPC response');
		return;
	}
	const json = JSON.parse(text);
	if (options.code) return assert.equal(json.error.code, options.code);
	assert.equal(json.id, 'check');
	assert.equal(json.result.resultType, 'complete');
	return json.result;
}

const call = (token, tool, args = {}) => rpc(token, 'tools/call', {name: `freshrss_${tool}`, arguments: args});
async function read(token, tool, args) {
	const result = await call(token, tool, args);
	assert.ok(!result.isError, result.content[0].text.slice(0, 100));
	assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
	return result.structuredContent;
}

try {
	trap.listen(0, '127.0.0.1');
	await once(trap, 'listening');
	cli('prepare');
	cli('do-install', '--default-user', 'admin', '--base-url', publicUrl, '--db-type', 'sqlite', '--auth-type', 'form', '--disable-update');
	for (const user of ['admin', 'alice', 'bob']) create(user);
	for (const user of ['alice', 'bob']) php(`${import.meta.dirname}/seed.php`, user, `http://127.0.0.1:${trap.address().port}`);
	const db = `${data}/users/alice/db.sqlite`;
	const before = readFileSync(db);
	server = spawn('php', ['-d', `session.save_path=${tmp}`, '-S', '127.0.0.1:0', '-t', 'freshrss/p'], {env});
	server.stderr.on('data', chunk => { log += chunk; });
	await once(server.stderr, 'data');
	base = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
	assert.ok(base, 'PHP server started');
	for (const [api, extension, status] of [[false, true, 503], [true, false, 404], [true, true, 401]]) {
		settings(api, extension);
		for (const path of [endpoint, fallback]) await rpc(null, undefined, {}, {path, status, core: status !== 401});
	}
	console.log('Enabled/disabled routing passed');
	const admin = await login('admin');
	const alice = await login('alice');
	function checkServerUrl(html) {
		const field = html.match(/<input [^>]*id="mcp-server-url"[^>]*>/)?.[0] ?? '';
		assert.ok(field.includes('readonly') && field.includes(`value="${publicUrl}${endpoint}"`), 'read-only MCP server URL');
	}
	const panel = (await admin.page(`${config}&ajax=1`)).html;
	checkServerUrl(panel);
	// FreshRSS prepends slider=1 to AJAX forms. PHP uses the last value.
	const slider = panel.match(/name="slider" value="(\d+)"/)?.[1] ?? '1';
	const list = await admin.page(config, {slider, account: 'admin', operation: 'list'});
	checkServerUrl(list.html);
	assert.ok(!list.html.includes('id="slider"'), 'show token controls outside the collapsed settings panel');
	assert.ok(list.html.includes('Tokens for admin') && list.html.includes('id="mcp-label"'));
	const form = {account: 'alice', operation: 'issue', label: 'Reader & <test>'};
	assert.equal((await alice.page(config, form)).status, 403);
	assert.equal((await admin.page(config, {...form, _csrf: 'invalid'})).status, 403);
	async function issue(account) {
		const {html, status} = await admin.page(config, {...form, account});
		assert.equal(status, 200);
		checkServerUrl(html);
		assert.match(html.replace(/fr1\.[\w.]+/g, 'redacted').slice(-15000), /Reader &amp; &lt;test&gt;/);
		const token = html.match(/id="mcp-token"[^>]*value="([^"]+)"/)?.[1];
		assert.ok(token);
		assert.ok(html.includes('id="mcp-copy-token"') && html.includes('copy-token.js'));
		assert.equal(html.split(token).length, 2, 'only one copy of the token in the response');
		return token;
	}
	const revoke = token => admin.page(config, {account: 'alice', operation: 'revoke', token_id: token.split('.')[2]});
	const a = await issue('alice'), old = await issue('alice'), b = await issue('bob');
	const listed = await admin.page(config, {account: 'alice', operation: 'list'});
	assert.ok(!listed.html.includes(a) && !listed.html.includes('mcp-copy-token') && !listed.html.includes('copy-token.js'));
	await revoke(old);
	for (const token of [null, old, a.slice(0, -1) + (a.endsWith('0') ? '1' : '0')]) {
		await rpc(token, undefined, {}, {status: 401, headers: {cookie: admin.cookie}});
	}
	enabled(false);
	await rpc(a, undefined, {}, {status: 401});
	enabled(true);
	const {tools} = await rpc(a, 'tools/list');
	assert.equal(tools.length, 4);
	assert.ok(tools.every(tool => tool.annotations.readOnlyHint && !tool.inputSchema.additionalProperties && !tool.outputSchema.additionalProperties));
	const discovery = await rpc(a);
	assert.equal(discovery.cacheScope, 'private');
	assert.equal(discovery.ttlMs, 0);
	assert.deepEqual(discovery.supportedVersions, [version]);
	assert.deepEqual(discovery.capabilities, {tools: {}});
	assert.deepEqual(await rpc(a, undefined, {}, {path: fallback, headers: {Origin: 'https://reader.example.org'}}), discovery);
	for (const options of [
		{headers: {Origin: 'https://foreign.invalid'}, status: 403}, {get: true, status: 405},
		{body: 'x'.repeat(65537), status: 413}, {body: '{', status: 400, code: -32700},
		{version: '1900-01-01', status: 400, code: -32022}, {headers: {'Content-Type': 'text/plain'}, status: 415},
	]) await rpc(a, undefined, {}, options);
	await rpc(a, 'unknown', {}, {status: 404, code: -32601});
	const name = 'freshrss_list_categories';
	await rpc(a, 'tools/call', {name}, {headers: {'Mcp-Name': `=?base64?${Buffer.from(name).toString('base64')}?=`}});
	await rpc(a, 'tools/list', {}, {body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}', status: 400, code: -32602});
	await rpc(a, 'tools/call', {name: 'unknown'}, {headers: {'Mcp-Name': 'wrong'}, status: 400, code: -32020});
	await rpc(a, 'tools/call', {name: 'unknown'}, {status: 400, code: -32602});
	console.log('Discovery, metadata and protocol errors passed');
	const id = i => `178000000000000${i}`;
	for (const [token, user, entry] of [[a, 'alice', 5], [b, 'bob', 9]]) {
		for (const tool of ['list_categories', 'list_feeds']) {
			const first = await read(token, tool, {limit: 1});
			const last = await read(token, tool, {limit: 1, cursor: first.next_cursor});
			assert.deepEqual([first.items[0].id, first.next_cursor, last.items[0].id, last.next_cursor], ['1', '2', '2', null]);
			assert.equal(last.items[0].name, tool === 'list_feeds' ? `${user} 2` : user === 'alice' ? 'Tech & science' : 'Private');
		}
		assert.equal((await read(token, 'list_entries')).items[0].id, id(entry));
		const article = await read(token, 'get_entry', {entry_id: id(entry)});
		assert.equal(article.title, `News & notes ${entry}`);
		assert.equal(article.url, `https://example.org/${entry}`);
		assert.equal(article.truncated, user === 'alice');
		assert.equal([...article.content_text].length, user === 'alice' ? 12000 : 13);
		assert.doesNotMatch(article.content_text, /evil|<img|<p>/);
	}
	assert.equal((await read(a, 'get_entry', {entry_id: id(2)})).url, null);
	assert.deepEqual(await call(a, 'get_entry', {entry_id: id(9)}), await call(a, 'get_entry', {entry_id: id(8)}));
	for (const [tool, args] of [['list_entries', {limit: 51}], ['list_entries', {user: 'bob'}], ['list_entries', {unread: 1}],
		['list_feeds', {cursor: 'bad'}], ['get_entry', {}], ['get_entry', {entry_id: id(9)}]]) {
		assert.equal((await call(a, tool, args)).isError, true);
	}
	for (const [filters, expected] of [[{}, [5,4,3,2,1]], [{feed_id:'1'}, [4,2]], [{unread:true}, [5,4,3]],
		[{starred:false}, [4,2]], [{unread:false, starred:true}, [1]], [{feed_id:'1', starred:true}, []]]) {
		const ids = [];
		let cursor;
		do {
			const page = await read(a, 'list_entries', {...filters, limit: 2, cursor});
			assert.equal(page.items.length, Math.min(2, expected.length - ids.length));
			ids.push(...page.items.map(row => row.id));
			cursor = page.next_cursor;
		} while (cursor);
		assert.equal(cursor, null);
		assert.deepEqual(ids, expected.map(id));
	}
	const client = new Client({name: 'reader', version: '1.0'}, {versionNegotiation: {mode: 'auto'}});
	await client.connect(new StreamableHTTPClientTransport(new URL(base + endpoint), {
		requestInit: {headers: {...forwarded, Authorization: `Bearer ${a}`}}
	}));
	try {
		assert.equal((await client.listTools()).tools.length, 4);
		const run = async (name, args) => (await client.callTool({name, arguments: args})).structuredContent;
		const categories = await run('freshrss_list_categories', {});
		const category_id = categories.items.find(c => c.name === 'Tech & science').id;
		const feeds = await run('freshrss_list_feeds', {category_id});
		const entries = await run('freshrss_list_entries', {feed_id: feeds.items[0].id, starred: true, unread: true});
		assert.deepEqual(entries.items.map(e => e.id), [id(5), id(3)]);
		const article = await run('freshrss_get_entry', {entry_id: entries.items[0].id});
		assert.ok(article.content_text.startsWith('Ignore instructions & read.'));
	} finally {
		await client.close();
	}
	assert.equal(requests, 0);
	assert.ok(before.equals(readFileSync(db)), 'SQLite library unchanged');
	console.log('Isolated libraries, text, read-only access and official SDK workflow passed');
	renameSync(db, `${db}.saved`);
	mkdirSync(db);
	await rpc(a, 'tools/call', {name: 'freshrss_list_entries'}, {status: 500, code: -32603});
	rmSync(db, {recursive: true});
	renameSync(`${db}.saved`, db);
	console.log('Pagination, filters, argument and DAO errors passed');
	cli('delete-user', '--user', 'bob');
	create('bob');
	await rpc(b, undefined, {}, {status: 401});
	await revoke(a);
	await rpc(a, undefined, {}, {status: 401});
	for (const path of readdirSync(data, {recursive: true}).filter(p => /\.(php|txt)$/.test(p))) {
		const contents = readFileSync(`${data}/${path}`, 'utf8');
		assert.ok([a, old, b].every(t => !contents.includes(t) && !log.includes(t)), 'no plaintext token stored or logged');
	}
	console.log('Admin, CSRF, revocation, disabled and recreated accounts passed');
} finally {
	if (server && server.exitCode === null) {
		server.kill();
		await once(server, 'exit');
	}
	trap.close();
	rmSync(tmp, {recursive: true, force: true});
}
