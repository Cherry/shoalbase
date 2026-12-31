// mysql2's raw column values and field packets as mysqli hands them to phpMyAdmin.
import { BINARY_CHARSET, FieldMetadata, MysqlType } from '../../../lib/pma/field-metadata.ts';

import type { FieldPacket } from 'mysql2/promise';

export type DbiValue = string | null;

// JSON arrives with the binary charset but is UTF-8 text, which PHP treats as an ordinary string.
export function decodeValue(value: Buffer | null, field: FieldPacket): DbiValue {
	if (value === null) {
		return null;
	}
	// mysqlnd hands BIT columns of text-protocol results to PHP as decimal integer strings.
	if (field.columnType === MysqlType.BIT) {
		return BigInt(`0x${value.toString('hex') || '0'}`).toString();
	}
	if (field.characterSet === BINARY_CHARSET && field.columnType !== MysqlType.JSON) {
		return value.toString('latin1');
	}
	return value.toString('utf8');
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
