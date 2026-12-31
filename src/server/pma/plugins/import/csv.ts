// Ports of Plugins\Import\ImportCsv and ImportLdi.
import { ImportDie, type ImportPlugin, type ImportRun } from './engine.ts';
import { CsvReader, invalidCsvOption, unescapeCsvOption } from '../../../../lib/pma/export-import/csv-import.ts';
import { analyzeTable } from '../../../../lib/pma/export-import/import-analysis.ts';
import { Message } from '../../../../lib/pma/message.ts';
import { isNumericString } from '../../../../lib/pma/php-compare.ts';
import { backquote } from '../../../../lib/twig/sanitize.ts';
import { Table } from '../../core/table.ts';
import { getTriggers } from '../export/engine.ts';

import type { DbiRow } from '../../core/dbi.ts';

// PHP's trim() set plus the backquote users may type around column names.
const trimColumn = (value: string): string => value.replaceAll(/^[ \t\r\n\0\v`]+|[ \t\r\n\0\v`]+$/g, '');

/** A $_POST value the plugin reads through Core::setPostAsGlobal(), or '' when it is absent. */
function postValue(run: ImportRun, name: string): string {
	const value = run.context.request.post[name];
	return typeof value === 'string' ? value : '';
}

/** $_REQUEST['csv_partial_import'] when it is a positive number, else 0 for every line. */
function partialImport(run: ImportRun): number {
	const value = run.context.request.params.csv_partial_import;
	if (typeof value !== 'string' || !isNumericString(value)) {
		return 0;
	}
	return Math.max(0, Math.trunc(Number(value)));
}

/** How many characters of rows one INSERT may hold, which even in UTF-8 stays below the 1 MiB max_allowed_packet of old servers. */
const BATCH_LENGTH = 262144;

/** Runs one INSERT per row as phpMyAdmin does, and combines the rows of long files, which would otherwise wait for the server once per row. */
class RowWriter {
	private rows: string[] = [];
	private length = 0;

	constructor(
		private readonly run: ImportRun,
		private readonly sqlStart: string,
		private readonly sqlEnd: string,
		private readonly canBatch: boolean,
	) {}

	private async insertOne(values: string): Promise<void> {
		const sql = `${this.sqlStart}${values}${this.sqlEnd}`;
		await this.run.runQuery(sql, sql);
	}

	async add(values: string): Promise<void> {
		// The first statements are shown to the user, so they stay separate.
		if (!this.canBatch || this.run.goSql || this.run.executedQueries < 50) {
			await this.insertOne(values);
			return;
		}
		if (this.length + values.length > BATCH_LENGTH) {
			await this.flush();
		}
		this.rows.push(values);
		this.length += values.length;
	}

	async flush(): Promise<void> {
		const { run, rows } = this;
		if (rows.length === 0) {
			return;
		}
		this.rows = [];
		this.length = 0;
		await run.runQuery('', '');
		if (run.error) {
			return;
		}
		if (await run.dbi.tryQuery(`${this.sqlStart}${rows.join('), (')}${this.sqlEnd}`) !== false) {
			run.executedQueries += rows.length;
			return;
		}
		// Running the rows one by one saves those before the wrong one and shows its error, as phpMyAdmin does.
		for (const values of rows) {
			await this.insertOne(values);
			if (run.error) {
				return;
			}
		}
		await run.runQuery('', '');
	}
}

/**
 * Whether several rows in one INSERT behave like one INSERT per row: a failure must leave none of the rows behind, which takes a
 * transactional table without triggers, as those may write to other tables, and without strict mode only a single row refuses
 * NULL in a NOT NULL column instead of storing 0 or ''.
 */
async function canBatchRows({ context }: ImportRun): Promise<boolean> {
	if (!await Table.get(context, context.table, context.db).isEngine('INNODB')) {
		return false;
	}
	const triggers = await getTriggers(context, context.db, context.table);
	if (triggers.length > 0) {
		return false;
	}
	const sqlMode = await context.dbi.fetchValue('SELECT @@sql_mode');
	return /STRICT_(?:TRANS|ALL)_TABLES/.test(String(sqlMode));
}

export class ImportCsv implements ImportPlugin {
	private formatError(run: ImportRun, line: number): void {
		run.message = Message.error('Invalid format of CSV input on line %d.');
		run.message.addParam(line);
		run.error = true;
	}

	// ImportCsv::getSqlTemplateAndRequiredFields(); null when a listed column does not exist.
	private async sqlTemplate(run: ImportRun, columns: string): Promise<[string, DbiRow[]] | null> {
		const { context } = run;
		let template = 'INSERT';
		if (context.request.post.csv_ignore !== undefined) {
			template += ' IGNORE';
		}
		template += ` INTO ${backquote(context.table)}`;
		const columnMap = await context.dbi.getColumns(context.db, context.table);
		const tableFields = columnMap.values().toArray();
		if (columns === '' || columns === '0') {
			return [`${template} VALUES (`, tableFields];
		}
		const fields: DbiRow[] = [];
		const names: string[] = [];
		for (const rawName of columns.split(/, ?/)) {
			const name = trimColumn(rawName);
			const field = tableFields.find(candidate => candidate.Field === name);
			if (field === undefined) {
				run.message = Message.error('Invalid column (%s) specified! Ensure that columns names are spelled correctly, separated by commas, and not enclosed in quotes.');
				run.message.addParam(name);
				run.error = true;
				return null;
			}
			fields.push(field);
			names.push(backquote(name));
		}
		return [`${template} (${names.join(', ')})  VALUES (`, fields];
	}

	// The analysing branch: guess the column types and create a new table, in a new database outside a database.
	private async buildTable(run: ImportRun, rows: (string | null)[][]): Promise<void> {
		const { context } = run;
		const { dbi, request } = context;
		const maxCols = rows.reduce((most, row) => Math.max(most, row.length), 0);
		for (const row of rows) {
			while (row.length < maxCols) {
				row.push('NULL');
			}
		}
		let columnNames: string[] = [];
		if (request.params.csv_col_names !== undefined && rows.length > 0) {
			columnNames = (rows.shift() as (string | null)[]).map(name => (name ?? '').trimEnd());
		}
		if (columnNames.length !== maxCols) {
			columnNames.push(...Array.from({ length: maxCols }, (_, index) => `COL ${index + 1}`));
		}
		const table = { name: await this.tableName(run), columns: columnNames, rows };
		const analysis = analyzeTable(table);
		let newDb = typeof request.params.csv_new_db_name === 'string' ? request.params.csv_new_db_name : '';
		if (newDb === '') {
			const databases = await dbi.fetchResult('SHOW DATABASES') as unknown[];
			newDb = `CSV_DB ${databases.length + 1}`;
		}
		// ImportPlugin::getDbnameAndOptions(): inside a database the table goes there and no database is created.
		if (context.db !== '') {
			await run.buildSql(context.db, [table], [analysis], null, false);
			return;
		}
		await run.buildSql(newDb, [table], [analysis], null);
	}

	// ImportCsv::getTableNameFromImport().
	private async tableName(run: ImportRun): Promise<string> {
		const { context } = run;
		const requested = context.request.params.csv_new_tbl_name;
		if (typeof requested === 'string' && requested !== '') {
			return requested;
		}
		const base = run.options.fileName.replace(/^.*[/\\]/, '');
		const encoder = new TextEncoder();
		const fileName = (base.endsWith('.csv') && base !== '.csv' ? base.slice(0, -4) : base).toLowerCase()
			.replaceAll(/\W/gu, character => '_'.repeat(encoder.encode(character).length));
		if (context.db === '') {
			return fileName;
		}
		const tables = (await context.dbi.fetchResult('SHOW TABLES') as unknown[]).map(String);
		if (tables.length === 0 || !tables.some(name => name.toLowerCase() === fileName.toLowerCase())) {
			return fileName;
		}
		const prefixed = tables.filter(name => name.toLowerCase().startsWith(`${fileName.toLowerCase()}_`));
		return `${fileName}_${prefixed.length + 1}`;
	}

	async doImport(run: ImportRun): Promise<void> {
		const { context } = run;
		const { dbi, request } = context;
		const options = {
			terminated: unescapeCsvOption(postValue(run, 'csv_terminated')),
			enclosed: unescapeCsvOption(postValue(run, 'csv_enclosed')),
			escaped: unescapeCsvOption(postValue(run, 'csv_escaped')),
			newLine: unescapeCsvOption(postValue(run, 'csv_new_line')),
		};
		const invalid = invalidCsvOption(options);
		if (invalid !== null) {
			const message = Message.error('Invalid parameter for CSV import: %s');
			message.addParam(invalid);
			throw new ImportDie(message.getMessage(), '', run.options.errorUrl, message);
		}
		const analyze = run.options.importType !== 'table';
		let sqlTemplate = '';
		let fields: DbiRow[] = [];
		if (!analyze) {
			const template = await this.sqlTemplate(run, postValue(run, 'csv_columns'));
			if (template === null) {
				await run.runQuery('', '');
				return;
			}
			[sqlTemplate, fields] = template;
		}
		const maxLines = partialImport(run);
		let maxLinesConstraint = 0;
		if (maxLines > 0) {
			maxLinesConstraint = maxLines + 1 + (request.params.csv_col_names === undefined ? 0 : 1);
		}
		let sqlEnd = ')';
		if (request.post.csv_replace !== undefined) {
			sqlEnd += ' ON DUPLICATE KEY UPDATE ';
			sqlEnd += fields.map(field => `${backquote(field.Field)} = VALUES(${backquote(field.Field)})`).join(', ');
		}
		const writer = new RowWriter(run, sqlTemplate, sqlEnd, !analyze && await canBatchRows(run));
		const reader = new CsvReader({ ...options, maxLinesConstraint });
		run.readsWholeFile = analyze;
		const analyzed: (string | null)[][] = [];
		let line = 1;
		while (!run.error && !reader.done) {
			const data = await run.getNextChunk();
			const rows = data === true ? reader.end() : reader.read(data);
			if (analyze) {
				for (const row of rows) {
					analyzed.push(row);
				}
				continue;
			}
			for (const values of rows) {
				if (values.length !== fields.length) {
					if (values.at(-1) !== ';') {
						await writer.flush();
						if (run.error) {
							break;
						}
						run.message = Message.error('Invalid column count in CSV input on line %d.');
						run.message.addParam(line);
						run.error = true;
						break;
					}
					values.pop();
				}
				await writer.add(values.map(value => (value === null ? 'NULL' : `'${dbi.escapeString(value)}'`)).join(', '));
				if (run.error) {
					break;
				}
				line++;
			}
		}
		await writer.flush();
		// The line limit ends the import before the end of the file.
		run.finished = true;
		// Splitting got stuck after the rows before it were already queued.
		if (reader.formatErrorLine !== null && !run.error) {
			this.formatError(run, reader.formatErrorLine);
		}
		if (analyze) {
			await this.buildTable(run, analyzed);
		}
		await run.runQuery('', '');
	}
}

// The shape of PHP's upload temporary names, /tmp/php followed by six letters and digits.
function temporaryName(): string {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	const random = crypto.getRandomValues(new Uint8Array(6));
	return `/tmp/php${[...random].map(byte => alphabet[byte % alphabet.length]).join('')}`;
}

export class ImportLdi implements ImportPlugin {
	async doImport(run: ImportRun): Promise<void> {
		const { context } = run;
		const { dbi, request } = context;
		if (run.source === null || run.options.compression !== 'none' || run.options.charsetConversion) {
			run.message = Message.error('This plugin does not support compressed imports!');
			run.error = true;
			return;
		}
		const post = request.post;
		let sql = 'LOAD DATA';
		if (post.ldi_local_option !== undefined) {
			sql += ' LOCAL';
		}
		// PHP names the upload's temporary file; there is none here, so the statement gets a name of the same shape.
		sql += ` INFILE '${dbi.escapeString(temporaryName())}'`;
		if (post.ldi_replace !== undefined) {
			sql += ' REPLACE';
		} else if (post.ldi_ignore !== undefined) {
			sql += ' IGNORE';
		}
		sql += ` INTO TABLE ${backquote(context.table)}`;
		const terminated = postValue(run, 'ldi_terminated');
		const enclosed = postValue(run, 'ldi_enclosed');
		const escaped = postValue(run, 'ldi_escaped');
		let newLine = postValue(run, 'ldi_new_line');
		if (terminated !== '') {
			sql += ` FIELDS TERMINATED BY '${terminated}'`;
		}
		if (enclosed !== '') {
			sql += ` ENCLOSED BY '${dbi.escapeString(enclosed)}'`;
		}
		if (escaped !== '') {
			sql += ` ESCAPED BY '${dbi.escapeString(escaped)}'`;
		}
		if (newLine !== '') {
			if (newLine === 'auto') {
				newLine = String.raw`\n`;
			}
			sql += ` LINES TERMINATED BY '${newLine}'`;
		}
		if (run.skipQueries > 0) {
			sql += ` IGNORE ${run.skipQueries} LINES`;
			run.skipQueries = 0;
		}
		const columns = postValue(run, 'ldi_columns');
		if (columns !== '') {
			sql += ` (${columns.split(/, ?/).map(name => backquote(trimColumn(name))).join(', ')})`;
		}
		await run.runQuery(sql, sql);
		await run.runQuery('', '');
		run.finished = true;
	}
}

