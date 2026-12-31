// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { ImportSql } from './sql.ts';

import type { ImportRun } from './engine.ts';

/** Imports `chunks` and returns the statements that ran. */
async function importChunks(chunks: string[]): Promise<string[]> {
	const statements: string[] = [];
	const left = [...chunks];
	const run = {
		error: false,
		context: { request: { params: {}, post: {} } },
		getNextChunk: async () => left.shift() ?? true,
		runQuery: async (sql: string) => {
			if (sql !== '') {
				statements.push(sql);
			}
		},
	};
	await new ImportSql().doImport(run as unknown as ImportRun);
	return statements;
}

describe('ImportSql', () => {
	it('imports a big dump that starts with many DELIMITER lines', async () => {
		const triggers = Array.from({ length: 20 }, (_, index) => `DELIMITER $$\nCREATE TRIGGER t${index} BEGIN SELECT 1; END$$\nDELIMITER ;\n`);
		const insert = `INSERT INTO t VALUES ('${'x'.repeat(524288)}');\n`;
		const statements = await importChunks([triggers.join(''), ...Array.from({ length: 40 }, () => insert)]);
		expect(statements).toHaveLength(60);
		expect(statements[19]).toBe('CREATE TRIGGER t19 BEGIN SELECT 1; END');
	});

	it('still stops at a quote that is never closed', async () => {
		const chunks = ['SELECT 1;\nSELECT \'', ...Array.from({ length: 40 }, () => 'x'.repeat(524288))];
		await expect(importChunks(chunks)).rejects.toThrow('longer than 16 million characters');
	});
});
