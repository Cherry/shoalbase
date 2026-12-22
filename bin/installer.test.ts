// @vitest-environment node
import { once } from 'node:events';
import net from 'node:net';

import { describe, expect, it } from 'vitest';

import {
	parsePort,
	pinFor,
	releaseRef,
	serverEntry,
} from './installer.ts';

describe('releaseRef', () => {
	it('clones the release tag a published installer was cut from', () => {
		expect(releaseRef('1.4.2')).toBe('v1.4.2');
	});

	it('clones the default branch from an unreleased checkout', () => {
		expect(releaseRef('0.0.0-semantically-released')).toBeUndefined();
		expect(releaseRef('2.0.0-beta.1')).toBeUndefined();
	});
});

describe('serverEntry', () => {
	it('leaves out the default port and plain connections', () => {
		expect(serverEntry({ host: 'db.example.com', port: 3306, ssl: false })).toEqual({ host: 'db.example.com' });
	});

	it('keeps a custom port, TLS and the pin', () => {
		expect(serverEntry({ host: 'db.example.com', port: 3307, ssl: true, pin: 'abc=' })).toEqual({ host: 'db.example.com', port: 3307, ssl: true, pin: 'abc=' });
	});
});

describe('parsePort', () => {
	it('defaults to 3306 and accepts valid ports', () => {
		expect(parsePort('')).toBe(3306);
		expect(parsePort('3307')).toBe(3307);
	});

	it.each(['abc', '0', '65536', '33.5'])('refuses %s, which the Worker would not accept', (answer) => {
		expect(parsePort(answer)).toBeUndefined();
	});
});

describe('pinFor', () => {
	it.each([
		['hangs up without a greeting', '', 'closed the connection'],
		['answers with an error packet', '\u{5}\0\0\0\u{7F}error', 'did not send a MySQL greeting'],
	])('fails instead of waiting when the server %s', async (_name, answer, message) => {
		const server = net.createServer((socket) => {
			socket.on('error', () => {});
			socket.end(answer);
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const { port } = server.address() as net.AddressInfo;
		try {
			await expect(pinFor('127.0.0.1', port)).rejects.toThrow(message);
		} finally {
			server.close();
		}
	});
});
