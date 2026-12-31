// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { ImportCsv } from './csv.ts';

import type { ImportRun } from './engine.ts';

const ROWS = 200;

/** Imports a CSV file into an InnoDB table and returns how many INSERT statements that took. */
async function countInserts(triggers: Record<string, string>[]): Promise<number> {
	let inserts = 0;
	const chunks = [Array.from({ length: ROWS }, (_, index) => `${index}\n`).join('')];
	const dbi = {
		getColumns: async () => new Map([['id', { Field: 'id' }]]),
		getCachedTableContent: () => {
			return { TABLE_NAME: 't', ENGINE: 'InnoDB' };
		},
		getCollateForIS: async () => '',
		escapeString: (value: string) => value,
		fetchResult: async (sql: string) => (sql.includes('information_schema.TRIGGERS') ? triggers : []),
		fetchValue: async () => 'STRICT_TRANS_TABLES',
		tryQuery: async () => {
			inserts++;
			return {};
		},
	};
	const post = { csv_terminated: ',', csv_enclosed: '"', csv_escaped: '"', csv_new_line: 'auto', csv_columns: '' };
	const run = {
		error: false,
		executedQueries: 0,
		options: { importType: 'table' },
		context: { db: 'd', table: 't', dbi, config: { Server: {} }, request: { post, params: post } },
		dbi,
		getNextChunk: async () => chunks.shift() ?? true,
		runQuery: async (sql: string) => {
			if (sql !== '') {
				inserts++;
				run.executedQueries++;
			}
		},
	};
	await new ImportCsv().doImport(run as unknown as ImportRun);
	expect(run.executedQueries).toBe(ROWS);
	return inserts;
}

describe('ImportCsv', () => {
	it('combines rows, except in a table whose triggers would run again when a batch fails', async () => {
		expect(await countInserts([])).toBeLessThan(ROWS);
		expect(await countInserts([{ TRIGGER_NAME: 'audit', EVENT_MANIPULATION: 'INSERT' }])).toBe(ROWS);
	});
});
