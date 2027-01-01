// @vitest-environment node
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { ExportPdf } from './export-pdf.ts';
import { SingleFileStream } from '../../../lib/pma/export-import/compress.ts';
import { MysqlType } from '../../../lib/pma/field-metadata.ts';
import { toFieldMetadata } from '../core/field-values.ts';
import { ExportOutput, ExportRun } from '../plugins/export/engine.ts';

import type { PmaContext } from '../core/context.ts';
import type { FieldPacket } from 'mysql2/promise';

const FIELDS = ['id', 'note'].map(name => toFieldMetadata({ name, columnType: MysqlType.VAR_STRING, characterSet: 45, flags: 0 } as FieldPacket));
const BATCH = 500;

/** Text that hardly compresses, so few rows are enough to stream, and that still fits on one line. */
function noise(seed: number): string {
	return [1, 2].map(part => createHash('sha512').update(`${seed}-${part}`).digest('base64')).join(' ');
}

/** A table whose rows only exist while they are read, as in a RowStream. */
function exportOf(rowCount: number, { asFile = true, separateFiles = false } = {}): { plugin: ExportPdf; out: ExportOutput; file: SingleFileStream; } {
	const stream = () => {
		let sent = 0;
		return {
			getFieldsMeta: () => FIELDS,
			nextRows: async () => {
				const rows = Array.from({ length: Math.min(BATCH, rowCount - sent) }, (_row, index) => [String(sent + index + 1), noise(sent + index)]);
				sent += rows.length;
				return rows.length === 0 ? null : rows;
			},
			close: () => {},
		};
	};
	const file = new SingleFileStream(false);
	const out = new ExportOutput(false, asFile, separateFiles, () => file);
	const context = { dbi: { stream: async () => stream() }, request: { post: {} } } as unknown as PmaContext;
	const plugin = new ExportPdf(new ExportRun(context, {}, out, '\n', {} as ExportRun['properties']));
	return { plugin, out, file };
}

describe('ExportPdf', () => {
	it('starts the download of a big table before its last row and completes the file', async () => {
		const { plugin, out, file } = exportOf(60000);
		const download = new Response(file.readable).text();
		await plugin.exportHeader();
		await plugin.exportData('db', 'big', 'SELECT', {});
		await expect(Promise.race([out.streamed, 'nothing yet'])).resolves.toBe(file.readable);
		await plugin.exportFooter();
		await out.finish();
		const text = await download;
		expect(text.startsWith('%PDF-1.7')).toBe(true);
		expect(text.endsWith('%%EOF\n')).toBe(true);
		const pageCount = Number(/\/Type \/Pages .*\/Count (\d+)/.exec(text)?.[1]);
		expect(pageCount).toBeGreaterThan(100);
		expect(text).toContain(`stream\n[(${pageCount})] TJ\nendstream`);
	}, 30000);

	it.each([
		['a table that fits in memory', 100, {}],
		['text shown in the page', 60000, { asFile: false }],
		['separate files, which upstream leaves empty', 60000, { separateFiles: true }],
	])('writes nothing before the end for %s', async (_case, rowCount, options) => {
		const { plugin, out } = exportOf(rowCount, options);
		await plugin.exportHeader();
		await plugin.exportData('db', 'big', 'SELECT', {});
		expect(out.echoed).toEqual([]);
		await plugin.exportFooter();
		expect(out.echoed).toHaveLength(1);
	}, 30000);
});
