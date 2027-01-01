// @vitest-environment node
import { createConnection, createServer } from 'mysql2';
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { decodeValue } from './pma/core/field-values';
import { readRowsAsText } from './text-rows';

import type { Connection, FieldPacket } from 'mysql2';
import type { AddressInfo } from 'node:net';

const VAR_STRING = 253;
const BIT = 16;
const JSON_TYPE = 245;
const LATIN1 = 8;
const UTF8MB4 = 45;
const BINARY = 63;

/** How dbi.ts runs every query. */
const AS_TEXT = { rowsAsArray: true, typeCast: false };

const column = (name: string, columnType: number, characterSet: number) => {
	return { catalog: 'def', schema: 'd', table: 't', orgTable: 't', name, orgName: name, characterSet, columnLength: 1000, columnType, flags: 0, decimals: 0 };
};
const columns = [
	column('text', VAR_STRING, UTF8MB4),
	column('bytes', VAR_STRING, BINARY),
	column('bits', BIT, BINARY),
	column('json', JSON_TYPE, BINARY),
];
const rows = [
	['plain', Buffer.from([0, 200, 255]), Buffer.from([1, 2]), '{"a":"é"}'],
	['', Buffer.alloc(0), Buffer.from([0]), '[]'],
	[null, null, null, null],
	['ünïcödé 🐬', Buffer.from('é'), Buffer.from('ff'.repeat(8), 'hex'), '"🐬"'],
	// Longer than one length byte can say, and together longer than one network chunk.
	...Array.from({ length: 50 }, (_, index) => [`${index}é`.repeat(1000), Buffer.alloc(300, index), Buffer.from([index]), `"${'x'.repeat(5000)}"`]),
];

// The server writes strings only, so the bytes of each value travel as one character each.
const onWire = (value: string | Buffer | null): string | null => (value === null ? null : Buffer.from(value as string).toString('latin1'));

describe('readRowsAsText', () => {
	const server = createServer((connection) => {
		const session = connection as unknown as Record<string, (...args: unknown[]) => void>;
		session.serverHandshake({ protocolVersion: 10, serverVersion: '8.4.0', connectionId: 1, statusFlags: 2, characterSet: LATIN1, capabilityFlags: 0xFF_FF_FF & ~2048 });
		// The clients hang up without a goodbye when the tests are done.
		connection.on('error', () => {});
		connection.on('query', () => {
			session.writeTextResult(rows.map(row => Object.fromEntries(row.map((value, index) => [columns[index].name, onWire(value)]))), columns);
		});
	});
	const connections: Connection[] = [];

	const connect = (): Connection => {
		const connection = createConnection({ host: '127.0.0.1', port: (server as unknown as { _server: { address(): AddressInfo; }; })._server.address().port, user: 'u', disableEval: true });
		connections.push(connection);
		return connection;
	};

	const query = (connection: Connection, options: object) => new Promise<{ result: unknown[][]; fields: FieldPacket[]; }>((resolve, reject) => {
		connection.query({ sql: 'SELECT 1', ...options }, (error, result, fields) => {
			if (error) {
				reject(error);
			} else {
				resolve({ result: result as unknown[][], fields });
			}
		});
	});

	beforeAll(async () => {
		await new Promise<void>((resolve) => {
			// The typings leave out what it passes on to net.Server.
			(server as unknown as { listen(port: number, host: string, done: () => void): void; }).listen(0, '127.0.0.1', resolve);
		});
	});

	afterAll(() => {
		for (const connection of connections) {
			connection.destroy();
		}
		server.close(() => {});
	});

	it('returns what decoding mysql2\'s own Buffers gives', async () => {
		const plain = await query(connect(), AS_TEXT);
		const expected = plain.result.map(row => row.map((value, index) => decodeValue(value as Buffer | null, plain.fields[index])));
		const connection = connect();
		readRowsAsText(connection as never);
		const { result } = await query(connection, AS_TEXT);
		expect(result[0]).toEqual(['plain', '\0\u{C8}\u{FF}', '258', '{"a":"é"}']);
		expect(result[2]).toEqual([null, null, null, null]);
		expect(result[3]).toEqual(['ünïcödé 🐬', '\u{C3}\u{A9}', '18446744073709551615', '"🐬"']);
		expect(result).toEqual(expected);
	});

	it('leaves queries that ask for other rows alone', async () => {
		const connection = connect();
		readRowsAsText(connection as never);
		const { result } = await query(connection, { rowsAsArray: false });
		expect(result[0]).toMatchObject({ text: 'plain', bytes: Buffer.from([0, 200, 255]) });
	});
});
