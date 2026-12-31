import { describe, expect, it } from 'vitest';

import {
	type CsvOptions,
	CsvReader,
	invalidCsvOption,
	unescapeCsvOption,
} from './csv-import.ts';

/** Reads `text` in chunks of `size` characters. */
function parseCsv(text: string, options: CsvOptions, size = 1_000_000): { rows: (string | null)[][]; formatErrorLine: number | null; } {
	const reader = new CsvReader(options);
	const chars = [...text];
	const rows: (string | null)[][] = [];
	for (let offset = 0; offset < chars.length && !reader.done; offset += size) {
		rows.push(...reader.read(chars.slice(offset, offset + size).join('')));
	}
	if (!reader.done) {
		rows.push(...reader.end());
	}
	return { rows, formatErrorLine: reader.formatErrorLine };
}

const defaults = { terminated: ',', enclosed: '"', escaped: '"', newLine: 'auto', maxLinesConstraint: 0 };

describe('parseCsv', () => {
	it('splits quoted values with separators, doubled quotes, newlines and unquoted NULL', () => {
		const result = parseCsv('id,name\n1,"a, b"\n2,"say ""hi"""\n3,NULL\n4,"multi\nline"\n', defaults);
		expect(result).toEqual({
			rows: [['id', 'name'], ['1', 'a, b'], ['2', 'say "hi"'], ['3', null], ['4', 'multi\nline']],
			formatErrorLine: null,
		});
	});

	it('keeps a quoted NULL as text and accepts CRLF or a missing final newline', () => {
		expect(parseCsv('"NULL",x\r\n10,y', defaults).rows).toEqual([['NULL', 'x'], ['10', 'y']]);
	});

	it('reads multi-character separators, a separate escape character and a custom line end', () => {
		const options = { ...defaults, terminated: '||', escaped: '\\', newLine: ';' };
		expect(parseCsv(String.raw`a||"b\"c"||;d||e;`, options).rows).toEqual([['a', 'b"c', ''], ['d', 'e']]);
	});

	it('reads unenclosed values when the enclosure is empty', () => {
		expect(parseCsv('1;a\n2;b\n', { ...defaults, terminated: ';', enclosed: '' }).rows).toEqual([['1', 'a'], ['2', 'b']]);
	});

	it('stops after the line limit', () => {
		expect(parseCsv('1\n2\n3\n', { ...defaults, maxLinesConstraint: 3 }).rows).toEqual([['1'], ['2']]);
	});

	it('keeps an unterminated quote at the end as the last value', () => {
		expect(parseCsv('1,"open\n', defaults).rows).toEqual([['1', 'open\n']]);
	});

	it.each([['a', ','], ['"', '"'], [',', '"']])('gets stuck on %j when the line end is %j, as the oracle reports', (text, newLine) => {
		expect(parseCsv(text, { ...defaults, newLine })).toEqual({ rows: [], formatErrorLine: 1 });
	});

	// Each of these was checked against the 5.2.3 oracle with a table import.
	it('keeps text after a closing quote and the line end in the same value, as PHP does', () => {
		expect(parseCsv('a,"b"x\n', defaults).rows).toEqual([['a', 'bx\n']]);
		expect(parseCsv('"a""",b\n', defaults).rows).toEqual([['a"', 'b']]);
		expect(parseCsv('a||b|', { ...defaults, terminated: '||', escaped: '\\', newLine: '|' }).rows).toEqual([['a', 'b']]);
	});

	it.each([
		['"', { terminated: ',', escaped: '\\', newLine: '\\' }],
		['"', { terminated: '||', newLine: '|' }],
		[',', { newLine: ',' }],
	])('stops at an escape, quote or separator that ends the input: %j', (text, options) => {
		expect(parseCsv(text, { ...defaults, ...options }).formatErrorLine).toBe(1);
	});

	it('reads a value whose quote is never closed up to a quote line end', () => {
		expect(parseCsv('"a', { ...defaults, escaped: '\\', newLine: '"' }).rows).toEqual([['a']]);
		expect(parseCsv('x\r', defaults).rows).toEqual([['x']]);
	});

	it('returns instead of spinning where PHP never leaves its loop', () => {
		expect(parseCsv('|a|"', { terminated: '|||', enclosed: '|', escaped: '"', newLine: '|', maxLinesConstraint: 0 })).toEqual({ rows: [], formatErrorLine: null });
	});

	it('ends the line without the value when a separator ending in the line end closes the input', () => {
		// The fallback steps past the separator's first character, so the next pass resumes at the finished line end.
		expect(parseCsv(';;;|', { ...defaults, terminated: ';|', newLine: '|' })).toEqual({ rows: [[]], formatErrorLine: null });
	});

	it('ignores input without any line end, as upstream never parses that chunk', () => {
		expect(parseCsv('', defaults).rows).toEqual([]);
		expect(parseCsv('abc', { ...defaults, newLine: ';' }).rows).toEqual([['abc']]);
	});
});

describe('CsvReader', () => {
	it('returns the same rows however the text is cut into chunks', () => {
		const texts = [
			'id,name\r\n1,"a, b"\r\n2,"say ""hi"""\r3,NULL\n4,"multi\r\nline"\r\n\r\n5,\u{1F600}',
			'1,"open\n2,x\n3,y\n',
			',,\n,"",\n"a"x,b\n""",""\n',
			'a||b|c\n|| ||\n"x||y"||z|\n',
			String.raw`1,"a\"b"\n\,2`,
		];
		const variants = [{}, { terminated: '||' }, { escaped: '\\' }, { newLine: '\n' }, { newLine: '|' }, { maxLinesConstraint: 3 }, { enclosed: '' }];
		for (const text of texts) {
			for (const variant of variants) {
				const options = { ...defaults, ...variant };
				const whole = parseCsv(text, options);
				for (let size = 1; size < 12; size++) {
					expect(parseCsv(text, options, size), JSON.stringify([text, variant, size])).toEqual(whole);
				}
			}
		}
	});

	it('returns rows before the end of the text', () => {
		const reader = new CsvReader(defaults);
		expect(reader.read('1,a\n2,b\n3,c')).toEqual([['1', 'a'], ['2', 'b']]);
		expect(reader.done).toBe(false);
	});

	it('gives up on a row that never ends', () => {
		const reader = new CsvReader(defaults);
		expect(reader.read('1,a\n2,"')).toEqual([['1', 'a']]);
		for (let chunk = 0; chunk < 50 && !reader.done; chunk++) {
			expect(reader.read('x'.repeat(500000))).toEqual([]);
		}
		expect([reader.done, reader.formatErrorLine]).toEqual([true, 2]);
	});
});

describe('CSV options', () => {
	it('turns typed escape sequences into characters', () => {
		expect(unescapeCsvOption(String.raw`\t|\n|\r|\x`)).toBe('\t|\n|\r|\\x');
	});

	it.each([
		[{ terminated: '', enclosed: '"', escaped: '"', newLine: 'auto' }, 'Columns terminated with'],
		[{ terminated: ',', enclosed: 'xx', escaped: '"', newLine: 'auto' }, 'Columns enclosed with'],
		[{ terminated: ',', enclosed: '"', escaped: 'xx', newLine: 'auto' }, 'Columns escaped with'],
		[{ terminated: ',', enclosed: '"', escaped: '"', newLine: 'ab' }, 'Lines terminated with'],
		[{ terminated: ',', enclosed: '', escaped: '', newLine: '\n' }, null],
	])('names the first unusable option of %j', (options, label) => {
		expect(invalidCsvOption(options)).toBe(label);
	});
});
