import { type DbiValue, decodeValue, toFieldMetadata } from './field-values.ts';

import type { FieldMetadata } from '../../../lib/pma/field-metadata.ts';
import type { FieldPacket } from 'mysql2/promise';
import type { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';

/** About how much memory a value takes besides its content, so that rows full of NULL also fill a batch. */
const VALUE_OVERHEAD = 16;

/** The parts of mysql2's callback connection that a stream needs; without a callback, query() emits its rows one by one. */
export interface StreamingConnection extends EventEmitter {
	readonly stream: Duplex;
	query(options: { sql: string; rowsAsArray: boolean; typeCast: boolean; }): EventEmitter;
	pause(): void;
	resume(): void;
	destroy(): void;
}

/**
 * The first result set of a query, handed over in batches while the server is still sending it.
 * The connection cannot run anything else until the last batch was read or the stream was closed.
 */
export class RowStream {
	/** Resolves with the first batch ready, so a statement that fails early rejects here like a buffered query. */
	static async open(connection: StreamingConnection, sql: string, batchSize: number, describeError: (error: Error) => Error): Promise<RowStream> {
		const stream = new RowStream(connection, batchSize, describeError);
		stream.start(sql);
		await stream.batchReady();
		if (stream.failure !== undefined) {
			throw stream.failure;
		}
		return stream;
	}

	private fields: FieldPacket[] = [];
	private rows: DbiValue[][] = [];
	private size = 0;
	private paused = false;
	private ended = false;
	private failure: Error | undefined;
	private wake: (() => void) | undefined;

	private constructor(private readonly connection: StreamingConnection, private readonly batchSize: number, private readonly describeError: (error: Error) => Error) {}

	private start(sql: string): void {
		// mysql2 reports a dropped connection on the connection only, not on the query it was running.
		const onConnectionError = (error: Error) => {
			this.failure = error;
			this.finish();
		};
		this.connection.once('error', onConnectionError);
		let resultSets = 0;
		this.connection.query({ sql, rowsAsArray: true, typeCast: false })
			.on('fields', (fields?: FieldPacket[]) => {
				resultSets++;
				if (resultSets === 1) {
					this.fields = fields ?? [];
				}
			})
			.on('result', (row: unknown) => {
				if (resultSets === 1 && Array.isArray(row)) {
					this.addRow(row);
				}
			})
			.on('error', (error: Error) => {
				this.failure = this.describeError(error);
			})
			.on('end', () => {
				this.connection.removeListener('error', onConnectionError);
				this.finish();
			});
	}

	private addRow(row: (Buffer | string | null)[]): void {
		this.rows.push(row.map((value, index) => decodeValue(value, this.fields[index])));
		this.size += row.length * VALUE_OVERHEAD;
		for (const value of row) {
			this.size += value?.length ?? 0;
		}
		if (this.size >= this.batchSize && !this.paused) {
			this.paused = true;
			this.connection.pause();
			this.wake?.();
		}
	}

	private finish(): void {
		this.ended = true;
		this.wake?.();
	}

	private async batchReady(): Promise<void> {
		if (!this.paused && !this.ended) {
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
		}
	}

	getFieldsMeta(): FieldMetadata[] {
		return this.fields.map(field => toFieldMetadata(field));
	}

	getFieldNames(): string[] {
		return this.fields.map(field => field.name);
	}

	/** The next rows, or null after the last one. The server sends the batch after it in the meantime. */
	async nextRows(): Promise<DbiValue[][] | null> {
		await this.batchReady();
		if (this.failure !== undefined) {
			throw this.failure;
		}
		const rows = this.rows;
		this.rows = [];
		this.size = 0;
		if (this.paused) {
			this.paused = false;
			this.connection.resume();
		}
		return rows.length === 0 ? null : rows;
	}

	/** Drops the connection when rows are still arriving, since anything sent after them would wait for all of them. */
	close(): void {
		if (!this.ended) {
			this.connection.destroy();
			this.connection.stream.destroy();
			this.finish();
		}
	}
}
