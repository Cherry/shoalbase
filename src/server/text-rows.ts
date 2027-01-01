// Reads the rows of a query as strings without a Buffer per value, which took a third of the CPU time of pages with many rows.
import { type DbiValue, binaryValue, isBinaryField } from './pma/core/field-values.ts';

import type { FieldPacket } from 'mysql2/promise';

/** The parts of mysql2's packet that hold a row: values one after another, each behind its length. */
export interface RowPacket {
	readonly buffer: Buffer;
	offset: number;
	/** Moves past the length; null stands for NULL. */
	readLengthCodedNumber(): number | null;
}

function isAscii(buffer: Buffer, start: number, end: number): boolean {
	for (let index = start; index < end; index++) {
		if (buffer[index] > 0x7F) {
			return false;
		}
	}
	return true;
}

/** mysql2's row parser for one command, which it calls once per row. */
export class TextRowParser {
	private source: Buffer | undefined;
	private text = '';

	/** The values as mysqli returns them: text is UTF-8 and binary values have one character per byte. */
	next(packet: RowPacket, fields: FieldPacket[]): DbiValue[] {
		const { buffer } = packet;
		// Decoding a whole network chunk once and cutting values out of it is far cheaper than a native call for each of them.
		if (this.source !== buffer) {
			this.source = buffer;
			this.text = buffer.toString('latin1');
		}
		return fields.map((field) => {
			const length = packet.readLengthCodedNumber();
			if (length === null) {
				return null;
			}
			const start = packet.offset;
			const end = start + length;
			packet.offset = end;
			const bytes = this.text.slice(start, end);
			if (isBinaryField(field)) {
				return binaryValue(bytes, field);
			}
			return isAscii(buffer, start, end) ? bytes : buffer.toString('utf8', start, end);
		});
	}
}

interface QueryConnection {
	query(options: { rowsAsArray?: boolean; typeCast?: unknown; }, ...rest: unknown[]): object;
}

/** Makes a mysql2 connection return strings instead of Buffers for queries with `rowsAsArray` and without `typeCast`. */
export function readRowsAsText(connection: QueryConnection): void {
	const query = connection.query.bind(connection);
	connection.query = (options, ...rest) => {
		const command = query(options, ...rest);
		if (options.rowsAsArray === true && options.typeCast === false) {
			// mysql2 has no option for this and sets its own parser for every result set. If that ever changes, rows are Buffers again, which decodeValue() also reads.
			const parser = new TextRowParser();
			Object.defineProperty(command, '_rowParser', { get: () => parser, set: () => {} });
		}
		return command;
	};
}
