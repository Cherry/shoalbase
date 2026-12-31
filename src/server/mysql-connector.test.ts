// @vitest-environment node
import { once } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';

import {
	afterEach,
	describe,
	expect,
	it,
} from 'vitest';

import { rsaCertificate, rsaKey } from '~/lib/tls/test-fixtures';
import { connectFromWorker } from '~/server/mysql-connector';
import { RowStream, type StreamingConnection } from '~/server/pma/core/row-stream';

const PASSWORD = 'plaintext-password';
const SCRAMBLE = Buffer.from('abcdefghijklmnopqrst');
const SSL_REQUEST_LENGTH = 36;
// PROTOCOL_41, SSL, SECURE_CONNECTION and PLUGIN_AUTH, with LONG_PASSWORD so mysql2 skips MariaDB's extended capabilities.
const SSL_CAPABILITY = 0x8_00;
const CAPABILITIES = 0x1 | 0x2_00 | 0x80_00 | 0x8_00_00;

let server: net.Server | undefined;
afterEach(() => {
	server?.close();
});

function packet(sequence: number, body: Buffer) {
	const header = Buffer.alloc(4);
	header.writeUIntLE(body.length, 0, 3);
	header[3] = sequence;
	return Buffer.concat([header, body]);
}

function greeting(plugin: string, version: string, flags: number) {
	const capabilities = Buffer.alloc(4);
	capabilities.writeUInt32LE(flags);
	return packet(0, Buffer.concat([
		Buffer.from([10]),
		Buffer.from(`${version}\0`),
		Buffer.from([1, 0, 0, 0]),
		SCRAMBLE.subarray(0, 8),
		Buffer.from([0]),
		capabilities.subarray(0, 2),
		Buffer.from([45, 2, 0]),
		capabilities.subarray(2),
		Buffer.from([21]),
		Buffer.alloc(10),
		SCRAMBLE.subarray(8),
		Buffer.from(`\0${plugin}\0`),
	]));
}

/** A man in the middle that claims to be MariaDB; `replies` answer the client's encrypted packets in turn. */
async function startRogueServer(plugin: string, replies: Buffer[]) {
	const received: Buffer[] = [];
	server = net.createServer((socket) => {
		socket.on('error', () => {});
		socket.write(greeting(plugin, '12.3.2-MariaDB', CAPABILITIES | SSL_CAPABILITY));
		socket.once('data', (first: Buffer) => {
			socket.pause();
			if (first.length > SSL_REQUEST_LENGTH) {
				socket.unshift(first.subarray(SSL_REQUEST_LENGTH));
			}
			const secure = new tls.TLSSocket(socket, { isServer: true, key: rsaKey, cert: rsaCertificate });
			const pending = [...replies];
			secure.on('error', () => {});
			secure.on('data', (data: Buffer) => {
				received.push(data);
				const reply = pending.shift();
				if (reply) {
					secure.write(reply);
				}
			});
		});
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = server.address() as net.AddressInfo;
	return { port, received };
}

const OK = Buffer.from([0, 0, 0, 2, 0, 0, 0]);
const FULL_AUTHENTICATION = Buffer.from([1, 4]);
const switchTo = (plugin: string) => Buffer.concat([Buffer.from([0xFE]), Buffer.from(`${plugin}\0`), SCRAMBLE, Buffer.from([0])]);

describe('connectFromWorker to an unpinned TLS server', () => {
	it.each([
		['greets with sha256_password', 'sha256_password', [packet(3, OK)]],
		['greets with caching_sha2_password', 'caching_sha2_password', [packet(3, FULL_AUTHENTICATION), packet(5, OK)]],
		['switches to sha256_password', 'mysql_native_password', [packet(3, switchTo('sha256_password')), packet(5, OK)]],
		['switches to caching_sha2_password', 'mysql_native_password', [packet(3, switchTo('caching_sha2_password')), packet(5, FULL_AUTHENTICATION), packet(7, OK)]],
	])('never sends the password to a rogue server that %s', async (_name, plugin, replies) => {
		const { port, received } = await startRogueServer(plugin, replies);
		await expect(connectFromWorker({ host: '127.0.0.1', port, user: 'customer', password: PASSWORD, ssl: true })).rejects.toThrow();
		expect(received.length).toBeGreaterThan(0);
		expect(Buffer.concat(received).includes(PASSWORD)).toBe(false);
	});
});

describe('connectFromWorker without TLS', () => {
	it('asks for the RSA key when MySQL 8 has not cached the password, instead of failing the login', async () => {
		const received: Buffer[] = [];
		server = net.createServer((socket) => {
			socket.on('error', () => {});
			socket.write(greeting('caching_sha2_password', '8.4.13', CAPABILITIES));
			socket.on('data', (data: Buffer) => {
				received.push(data);
				if (received.length === 1) {
					socket.write(packet(2, FULL_AUTHENTICATION));
				} else {
					socket.end(packet(4, Buffer.from('\u{FF}\u{15}\u{4}#28000Access denied', 'latin1')));
				}
			});
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const { port } = server.address() as net.AddressInfo;
		await expect(connectFromWorker({ host: '127.0.0.1', port, user: 'customer', password: PASSWORD, ssl: false })).rejects.toThrow('Access denied');
		expect(received[1]).toEqual(packet(3, Buffer.from([2])));
		expect(Buffer.concat(received).includes(PASSWORD)).toBe(false);
	});
});

describe('a query on an open connection', () => {
	/** A server that accepts any login and answers the first query with `answer`. */
	async function connectTo(answer: (socket: net.Socket) => void) {
		server = net.createServer((socket) => {
			let packets = 0;
			socket.on('error', () => {});
			socket.write(greeting('mysql_native_password', '8.4.13', CAPABILITIES));
			socket.on('data', () => {
				packets++;
				if (packets === 1) {
					socket.write(packet(2, OK));
				} else {
					answer(socket);
				}
			});
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const { port } = server.address() as net.AddressInfo;
		return connectFromWorker({ host: '127.0.0.1', port, user: 'customer', password: PASSWORD, ssl: false });
	}

	it('fails when the server hangs up, instead of waiting forever', async () => {
		const connection = await connectTo(socket => socket.end());
		await expect(connection.query('SELECT SLEEP(10)')).rejects.toThrow('Connection lost');
	});

	it('leaves the rows of a paused result with the server', async () => {
		const text = (value: string) => Buffer.concat([Buffer.from([value.length]), Buffer.from(value)]);
		const column = Buffer.concat([...['def', '', 't', 't', 'c', 'c'].map(value => text(value)), Buffer.from([12, 45, 0, 200, 0, 0, 0, 0xFD, 0, 0, 0, 0, 0])]);
		const row = text('x'.repeat(200));
		const connection = await connectTo((socket) => {
			socket.write(Buffer.concat([packet(1, Buffer.from([1])), packet(2, column), packet(3, Buffer.from([0xFE, 0, 0, 2, 0]))]));
			socket.write(Buffer.concat(Array.from({ length: 50000 }, (_, index) => packet((index + 4) % 256, row))));
		});
		const { connection: raw } = connection as typeof connection & { connection: StreamingConnection; };
		const result = await RowStream.open(raw, 'SELECT c FROM t', 1000, error => error);
		await new Promise((resolve) => {
			setTimeout(resolve, 200);
		});
		expect(raw.stream.readableLength).toBeLessThan(1_000_000);
		expect(await result.nextRows()).toHaveLength(5);
		result.close();
	});
});
