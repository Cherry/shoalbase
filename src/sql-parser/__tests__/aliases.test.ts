import { describe, expect, it } from 'vitest';

import { Parser } from '../index.ts';
import { Misc } from '../utils/Misc.ts';

describe('getAliases', () => {
	it.each(['__proto__', 'constructor'])('keeps a database or table called %s out of the objects every request shares', (name) => {
		const [statement] = new Parser(`SELECT t.id AS renamed FROM \`${name}\`.t, db.\`${name}\` AS u`).statements;

		const aliases = Misc.getAliases(statement, 'db');

		expect(Object.keys(aliases)).toEqual([name, 'db']);
		expect(aliases.db.tables?.[name].alias).toBe('u');
		expect('tables' in Object.prototype || 'tables' in Object).toBe(false);
	});
});
