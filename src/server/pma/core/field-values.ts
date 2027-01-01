// mysql2's raw column values and field packets as mysqli hands them to phpMyAdmin.
import { BINARY_CHARSET, FieldMetadata, MysqlType } from '../../../lib/pma/field-metadata.ts';

import type { FieldPacket } from 'mysql2/promise';

export type DbiValue = string | null;

/** Whether a value is bytes, not text. JSON arrives with the binary charset but is UTF-8 text, which PHP treats as an ordinary string. */
export function isBinaryField(field: FieldPacket): boolean {
	return field.columnType === MysqlType.BIT || (field.characterSet === BINARY_CHARSET && field.columnType !== MysqlType.JSON);
}

/** A binary value from its bytes, one per character. */
export function binaryValue(bytes: string, field: FieldPacket): string {
	// mysqlnd hands BIT columns of text-protocol results to PHP as decimal integer strings.
	if (field.columnType === MysqlType.BIT) {
		let number = 0n;
		for (const byte of bytes) {
			number = (number * 256n) + BigInt(byte.codePointAt(0) as number);
		}
		return number.toString();
	}
	return bytes;
}

/** A value of a row; those of a connection with readRowsAsText() are strings already. */
export function decodeValue(value: Buffer | string | null, field: FieldPacket): DbiValue {
	if (value === null || typeof value === 'string') {
		return value;
	}
	return isBinaryField(field) ? binaryValue(value.toString('latin1'), field) : value.toString('utf8');
}

export function toFieldMetadata(field: FieldPacket): FieldMetadata {
	return new FieldMetadata(field.columnType ?? 0, field.flags as number, {
		name: field.name,
		orgname: field.orgName,
		table: field.table,
		orgtable: field.orgTable,
		charsetnr: field.characterSet ?? -1,
		decimals: field.decimals,
		length: field.columnLength ?? 0,
	});
}
