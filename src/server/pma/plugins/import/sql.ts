// Port of Plugins\Import\ImportSql: splits the input into statements with BufferedQuery and runs them one by one.
import { ImportFileError } from '../../../../lib/pma/export-import/import-errors.ts';
import { BufferedQuery } from '../../../../sql-parser/index.ts';

import type { ImportPlugin, ImportRun } from './engine.ts';

/** The most characters one statement may have, so that an unclosed quote does not collect the whole file in memory. */
const STATEMENT_LIMIT = 16_777_216;

const isEmpty = (value: string | false): boolean => [false, '', '0'].includes(value);

export class ImportSql implements ImportPlugin {
	// ImportSql::setSQLMode(): the compatibility options of the form.
	private async setSqlMode(run: ImportRun): Promise<void> {
		const params = run.context.request.params;
		const modes: string[] = [];
		if (typeof params.sql_compatibility === 'string' && params.sql_compatibility !== 'NONE') {
			modes.push(params.sql_compatibility);
		}
		if (params.sql_no_auto_value_on_zero !== undefined) {
			modes.push('NO_AUTO_VALUE_ON_ZERO');
		}
		if (modes.length === 0) {
			return;
		}
		await run.dbi.tryQuery(`SET SQL_MODE="${modes.join(',')}"`);
	}

	async doImport(run: ImportRun): Promise<void> {
		const { request } = run.context;
		await this.setSqlMode(run);
		const buffer = new BufferedQuery();
		const delimiter = request.post.sql_delimiter;
		if (typeof delimiter === 'string') {
			buffer.setDelimiter(delimiter);
		}
		let heldBack = '';
		while (!run.error) {
			const before = buffer.query.length;
			const statement = buffer.extract();
			if (isEmpty(statement)) {
				// A DELIMITER line also gives '', and more statements may follow it in the buffer.
				if (buffer.query.length < before) {
					continue;
				}
				if (buffer.query.length > STATEMENT_LIMIT) {
					throw new ImportFileError('The import stopped at a statement longer than 16 million characters, which can also mean that a quote or comment before it is not closed. Statements before it may already have been run.');
				}
				const next = await run.getNextChunk();
				if (next === true && heldBack === '') {
					break;
				}
				let data = heldBack + (next === true ? '' : next);
				heldBack = '';
				// The line feed that belongs to a CR may be at the start of the next chunk.
				if (next !== true && data.endsWith('\r')) {
					data = data.slice(0, -1);
					heldBack = '\r';
				}
				// A lone CR becomes LF so every statement is found on any platform.
				buffer.query += data.replaceAll(/\r($|[^\n])/g, '\n$1');
				continue;
			}
			await run.runQuery(statement as string, statement as string);
		}
		while (!run.error && buffer.query !== '' && buffer.query !== '0') {
			const statement = buffer.extract(true);
			// A DELIMITER without a value at the end of the file can never be completed.
			if (statement === false) {
				break;
			}
			if (isEmpty(statement)) {
				continue;
			}
			await run.runQuery(statement as string, statement as string);
		}
		if (run.error) {
			return;
		}
		await run.runQuery('', '');
	}
}
