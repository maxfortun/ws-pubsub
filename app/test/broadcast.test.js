// End to end: broadcasts to a platform realm's sockets by their meta.
//   WS_TEST_REDIS=redis://127.0.0.1:6379            platform Redis
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClient } from 'redis';
import WebSocket from 'ws';

const { WS_TEST_REDIS } = process.env;
const APP = fileURLToPath(new URL('..', import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const param = (name, value) => Buffer.from(`${name}: ${value}`).toString('base64').replace(/=+$/, '');

describe('broadcast', { skip: !WS_TEST_REDIS && 'set WS_TEST_REDIS' }, () => {
	let gateway, redis, port, stopBackend;

	before(async () => {
		redis = createClient({ url: WS_TEST_REDIS });
		await redis.connect();
		port = 39000 + Math.floor(Math.random() * 900);
		const platform = new URL(WS_TEST_REDIS);
		gateway = spawn(process.execPath, ['cluster.js'], {
			cwd: APP,
			env: { ...process.env, ENV: 'bctest', PORT: String(port), OS_CPUS: '1', REDIS_HOST: platform.hostname, REDIS_PORT: platform.port, DEBUG: '' },
			stdio: 'ignore',
		});
		// A backend for realms r1 and r2: "user:<id>" sets the socket's meta user_id
		let stop = false;
		stopBackend = () => { stop = true; };
		(async () => {
			const reader = redis.duplicate();
			await reader.connect();
			const streams = ['ws-bctest.req.r1', 'ws-bctest.req.r2'];
			for(const s of streams) await reader.xGroupCreate(s, 'svc', '0', { MKSTREAM: true }).catch(() => {});
			while(!stop) {
				const res = await reader.xReadGroup('svc', 'w', streams.map(key => ({ key, id: '>' })), { COUNT: 10, BLOCK: 300 });
				for(const { name, messages } of res || []) {
					for(const { id, message } of messages) {
						const env = JSON.parse(message.message);
						const text = env.message && Buffer.from(env.message, env.encoding === 'base64' ? 'base64' : 'utf8').toString();
						if(text?.startsWith('user:')) {
							await redis.xAdd(env.addr.topic, '*', { message: JSON.stringify({ addr: env.addr, wsctl: 'set_meta', meta: { user_id: text.slice(5) }, message: 'ok' }) });
						}
						await reader.xAck(name, 'svc', id);
					}
				}
			}
			await reader.disconnect();
		})();
		await sleep(1500);
	});

	after(async () => {
		stopBackend?.();
		gateway?.kill();
		await sleep(500);
		await redis?.quit();
	});

	const signIn = (realm, user_id) => new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/`, [param('ws-realm', realm)]);
		const messages = [];
		ws.on('message', data => {
			const text = String(data);
			if(text === 'ok') resolve({ ws, messages });
			else messages.push(text);
		});
		ws.on('open', () => ws.send(`user:${user_id}`));
		ws.on('error', reject);
	});

	it('reaches the realm\'s sockets whose meta matches, and no others', async () => {
		const a1 = await signIn('r1', 'u1');
		const a2 = await signIn('r1', 'u1');
		const b = await signIn('r1', 'u2');
		const other = await signIn('r2', 'u1');
		const bcast = data => redis.xAdd('ws-bctest.bcast', '*', { message: JSON.stringify(data) });

		await bcast({ realm: 'r1', match: { user_id: 'u1' }, message: 'hello u1' });
		await bcast({ realm: 'r1', match: {}, message: 'everyone?' });
		await bcast({ realm: 'r1', match: { user_id: { $ne: 'x' } }, message: 'operator?' });
		await bcast({ realm: 'r1', message: 'no match' });
		await sleep(800);

		assert.deepEqual(a1.messages, ['hello u1']);
		assert.deepEqual(a2.messages, ['hello u1']);
		assert.deepEqual(b.messages, []);
		assert.deepEqual(other.messages, [], 'other realm, same user_id');

		a1.ws.close();
		await sleep(300);
		await bcast({ realm: 'r1', match: { user_id: 'u1' }, message: 'after close' });
		await sleep(800);
		assert.deepEqual(a2.messages, ['hello u1', 'after close']);
		for(const s of [a2, b, other]) s.ws.close();
	});
});
