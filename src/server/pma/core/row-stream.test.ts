import { EventEmitter } from 'node:events';

import { describe, expect, it } from 'vitest';

import { DatabaseInterface, DbiQueryError } from './dbi.ts';
import { createConfig } from '../../../lib/pma/config.ts';
import { MysqlType } from '../../../lib/pma/field-metadata.ts';

import type { Connection } from 'mysql2/promise';

const FIELDS = [{ name: 'id', columnType: MysqlType.VAR_STRING, characterSet: 45, flags: 0 }];

/** mysql2's callback connection as a server that sends one row per step while it is not paused. */
class FakeServer extends EventEmitter {
	private paused = false;
	private command = new EventEmitter();
	private readonly pending: (() => void)[] = [];
	readonly stream = { destroy: () => {
		this.destroyed = true;
	} };
	destroyed = false;
	sent = 0;

	constructor(private readonly steps: (string | Error)[]) {
		super();
	}

	private advance(): void {
		while (!this.paused && this.pending.length > 0) {
			this.pending.shift()?.();
		}
	}

	query(): EventEmitter {
		const command = new EventEmitter();
		this.command = command;
		this.pending.push(() => command.emit('fields', FIELDS));
		for (const step of this.steps) {
			if (step instanceof Error) {
				this.pending.push(() => command.emit('error', step));
			} else {
				this.pending.push(() => {
					this.sent++;
					command.emit('result', [Buffer.from(step)]);
				});
			}
		}
		this.pending.push(() => command.emit('end'));
		queueMicrotask(() => this.advance());
		return command;
	}

	pause(): void {
		this.paused = true;
	}

	resume(): void {
		this.paused = false;
		queueMicrotask(() => this.advance());
	}

	destroy(): void {
		this.destroyed = true;
	}
}

const sqlError = (message: string): Error => Object.assign(new Error(message), { errno: 1317, sqlMessage: message });

function open(steps: (string | Error)[]) {
	const server = new FakeServer(steps);
	const query = async ({ sql }: { sql: string; }) => {
		if (sql.startsWith('SELECT @@version')) {
			return [[[Buffer.from('8.4.13'), Buffer.from('MySQL')]], ['@@version', '@@version_comment'].map((name) => {
				return { ...FIELDS[0], name };
			})];
		}
		return [{ affectedRows: 0, serverStatus: 2, warningStatus: 0 }, undefined];
	};
	const connection = { query, connection: server };
	const dbi = new DatabaseInterface({

		connect: async () => connection as unknown as Connection,
		config: createConfig({ host: 'db', user: 'customer' }),
		routeUrl: route => route,
	});
	return { dbi, server };
}

describe('RowStream', () => {
	it('hands rows over in batches and leaves the rest with the server', async () => {
		const { dbi, server } = open(['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee']);
		const result = await dbi.stream('SELECT', 40);
		expect(server.sent).toBe(2);
		expect(result.getFieldNames()).toEqual(['id']);
		expect(await result.nextRows()).toEqual([['aaaa'], ['bbbb']]);
		expect(await result.nextRows()).toEqual([['cccc'], ['dddd']]);
		expect(await result.nextRows()).toEqual([['eeee']]);
		expect(await result.nextRows()).toBeNull();
		result.close();
		expect(server.destroyed).toBe(false);
	});

	it('ends a batch of empty values too', async () => {
		const { dbi, server } = open(Array.from({ length: 9 }, () => ''));
		const result = await dbi.stream('SELECT', 40);
		expect(server.sent).toBeLessThan(9);
		result.close();
	});

	it('reports a failure in the first batch like a buffered query', async () => {
		const { dbi } = open(['aaaa', sqlError('Query execution was interrupted')]);
		expect(await dbi.tryStream('SELECT', 100)).toBe(false);
		expect(dbi.getError()).toBe('#1317 - Query execution was interrupted');
		await expect(open([sqlError('denied')]).dbi.stream('SELECT', 100)).rejects.toBeInstanceOf(DbiQueryError);
	});

	it('throws a failure that comes after the first batch while reading', async () => {
		const { dbi } = open(['aaaa', 'bbbb', sqlError('Query execution was interrupted')]);
		const result = await dbi.stream('SELECT', 4);
		await result.nextRows();
		await result.nextRows();
		await expect(result.nextRows()).rejects.toBeInstanceOf(DbiQueryError);
	});

	it('fails instead of waiting when the connection drops, which mysql2 only reports on the connection', async () => {
		const { dbi, server } = open(['aaaa', 'bbbb']);
		const result = await dbi.stream('SELECT', 4);
		server.emit('error', new Error('Connection lost'));
		await expect(result.nextRows()).rejects.toThrow('Connection lost');
	});

	it('drops the connection when it is closed before the last row', async () => {
		const { dbi, server } = open(['aaaa', 'bbbb', 'cccc']);
		const result = await dbi.stream('SELECT', 4);
		result.close();
		expect(server.destroyed).toBe(true);
		expect(server.sent).toBe(1);
	});
});
