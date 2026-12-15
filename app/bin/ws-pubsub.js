#!/usr/bin/env node
// ws-pubsub operator CLI: topics, sockets, sub, pub, bcast, send. See README (CLI).
import { parseArgs } from 'node:util';
import readline from 'node:readline';
import { createClient } from 'redis';

const USAGE = `Usage: ws-pubsub <command> [options]

Commands:
  topics [--pattern P]                       Streams of the env, with length, last entry, groups
  sockets [--realm R] [--wait MS]            Open sockets on all gateways, with meta (secrets redacted)
  sub <stream>... [--from ID] [--raw] [--count N]
                                             Print entries as JSON lines, until Ctrl-C (or N entries)
  pub <stream> [JSON]                        Add an entry; without JSON, one per stdin line
  bcast --realm R --match k=v[,k=v] [MSG]    Send MSG to the realm's sockets whose meta matches;
                                             without MSG, one message per stdin line
  send --ws ID --topic T [MSG]               Send MSG to one socket (ws, topic from 'sockets')

Options:
  --env ENV        Stream names ws-<ENV>.* (default: $ENV; required)
  --redis URL      redis://[user:password@]host:port[/db] (default: $REDIS_URL, or
                   $REDIS_HOST, $REDIS_PORT, $REDIS_PASSWORD). Prefer the env for passwords.
  --json           topics, sockets: JSON lines instead of a table
  -h, --help`;

const { values: opts, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		env: { type: 'string', default: process.env.ENV },
		redis: { type: 'string', default: process.env.REDIS_URL },
		pattern: { type: 'string' },
		realm: { type: 'string' },
		wait: { type: 'string', default: '1500' },
		from: { type: 'string', default: '$' },
		raw: { type: 'boolean' },
		count: { type: 'string' },
		match: { type: 'string' },
		ws: { type: 'string' },
		topic: { type: 'string' },
		json: { type: 'boolean' },
		help: { type: 'boolean', short: 'h' },
	},
});

const [command, ...args] = positionals;
const die = message => {
	console.error(message);
	process.exit(2);
};
if(opts.help || !command) {
	console.log(USAGE);
	process.exit(opts.help ? 0 : 2);
}
if(!opts.env) die('--env (or ENV) is required');

const prefix = `ws-${opts.env}.`;
const bcastStream = `${prefix}bcast`;

const connect = async () => {
	const client = opts.redis
		? createClient({ url: opts.redis })
		: createClient({ socket: { host: process.env.REDIS_HOST || 'localhost', port: Number(process.env.REDIS_PORT || 6379) }, password: process.env.REDIS_PASSWORD });
	client.on('error', err => die(`Redis: ${err.message || err}`));
	await client.connect();
	return client;
};

const age = ms => ms < 60000 ? `${Math.round(ms / 1000)}s` : ms < 3600000 ? `${Math.round(ms / 60000)}m` : ms < 86400000 ? `${Math.round(ms / 3600000)}h` : `${Math.round(ms / 86400000)}d`;
const table = rows => {
	if(!rows.length) return;
	const keys = Object.keys(rows[0]);
	const width = keys.map(k => Math.max(k.length, ...rows.map(r => String(r[k] ?? '').length)));
	const line = r => keys.map((k, i) => String(r[k] ?? '').padEnd(width[i])).join('  ').trimEnd();
	console.log(line(Object.fromEntries(keys.map(k => [k, k.toUpperCase()]))));
	rows.forEach(r => console.log(line(r)));
};
const parseJson = (text, what) => {
	try {
		return JSON.parse(text);
	} catch {
		die(`Not JSON (${what}): ${text}`);
	}
};
// The given argument, or each line of stdin
async function* inputs(arg) {
	if(arg !== undefined) {
		yield arg;
		return;
	}
	for await (const line of readline.createInterface({ input: process.stdin })) {
		if(line.trim()) yield line;
	}
}

const commands = {
	async topics(redis) {
		const rows = [];
		for await (const keys of redis.scanIterator({ MATCH: opts.pattern || `${prefix}*`, TYPE: 'stream', COUNT: 1000 })) {
			for(const key of [].concat(keys)) {
				const [length, last, groups] = await Promise.all([
					redis.xLen(key),
					redis.xRevRange(key, '+', '-', { COUNT: 1 }),
					redis.xInfoGroups(key).catch(() => []),
				]);
				const lastMs = last[0] ? Number(last[0].id.split('-')[0]) : null;
				rows.push({
					stream: key,
					length,
					last: lastMs ? age(Date.now() - lastMs) + ' ago' : '-',
					groups: groups.map(g => `${g.name}(consumers ${g.consumers}, pending ${g.pending}${g.lag != null ? `, lag ${g.lag}` : ''})`).join(' ') || '-',
				});
			}
		}
		rows.sort((a, b) => a.stream.localeCompare(b.stream));
		if(opts.json) rows.forEach(r => console.log(JSON.stringify(r)));
		else table(rows);
	},

	async sockets(redis) {
		const replyTo = `${prefix}ctl.${crypto.randomUUID()}`;
		await redis.xAdd(bcastStream, '*', { message: JSON.stringify({ wsctl: 'list_sockets', reply_to: replyTo, ...(opts.realm && { realm: opts.realm }) }) });
		const until = Date.now() + Number(opts.wait);
		let id = '0';
		const sockets = [];
		let gateways = 0;
		while(Date.now() < until) {
			const res = await redis.xRead({ key: replyTo, id }, { BLOCK: Math.max(1, until - Date.now()), COUNT: 100 });
			for(const { messages } of res || []) {
				for(const entry of messages) {
					id = entry.id;
					const reply = parseJson(entry.message.message, 'reply');
					gateways++;
					sockets.push(...reply.sockets.map(s => ({ gateway: reply.gateway, ...s })));
				}
			}
		}
		await redis.del(replyTo);
		if(opts.json) {
			sockets.forEach(s => console.log(JSON.stringify(s)));
		} else {
			table(sockets.map(s => ({
				ws: s.ws, realm: s.realm, routed: s.routed, open: age(Date.now() - s.opened_at), origin: s.origin || '-', topic: s.topic || '-',
				meta: JSON.stringify(s.meta),
			})));
			console.error(`${sockets.length} sockets on ${gateways} gateway processes`);
		}
	},

	async sub(redis) {
		if(!args.length) die('sub: stream names required');
		const ids = Object.fromEntries(args.map(s => [s, opts.from]));
		let left = opts.count ? Number(opts.count) : Infinity;
		process.on('SIGINT', () => process.exit(0));
		while(left > 0) {
			const res = await redis.xRead(args.map(key => ({ key, id: ids[key] })), { BLOCK: 5000, COUNT: 100 });
			for(const { name, messages } of res || []) {
				for(const { id, message } of messages) {
					ids[name] = id;
					let data = message.message;
					try { data = JSON.parse(data); } catch { /* not JSON: as is */ }
					console.log(JSON.stringify(opts.raw ? data : { stream: name, id, data }));
					if(--left <= 0) return;
				}
			}
		}
	},

	async pub(redis) {
		const [stream, json] = args;
		if(!stream) die('pub: stream name required');
		for await (const line of inputs(json)) {
			const data = parseJson(line, 'entry');
			console.log(await redis.xAdd(stream, '*', { message: JSON.stringify(data) }));
		}
	},

	async bcast(redis) {
		if(!opts.realm) die('bcast: --realm required');
		const match = Object.fromEntries((opts.match || '').split(',').filter(Boolean).map(pair => {
			const i = pair.indexOf('=');
			if(i < 1) die(`bcast: --match wants k=v, got ${pair}`);
			return [pair.slice(0, i), pair.slice(i + 1)];
		}));
		if(!Object.keys(match).length) die('bcast: --match required (no broadcast to a whole realm)');
		for await (const message of inputs(args[0])) {
			console.log(await redis.xAdd(bcastStream, '*', { message: JSON.stringify({ realm: opts.realm, match, message }) }, {
				TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: 10000 },
			}));
		}
	},

	async send(redis) {
		if(!opts.ws || !opts.topic) die('send: --ws and --topic required (see sockets)');
		for await (const message of inputs(args[0])) {
			console.log(await redis.xAdd(opts.topic, '*', { message: JSON.stringify({ addr: { ws: opts.ws, topic: opts.topic }, message }) }));
		}
	},
};

if(!commands[command]) die(`Unknown command ${command}\n\n${USAGE}`);
const redis = await connect();
await commands[command](redis);
await redis.quit();
