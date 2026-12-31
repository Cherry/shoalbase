import { randomBytes } from 'node:crypto';
import { deflateRawSync, gzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { createZip } from './compress.ts';
import { DamagedFileError, ImportFileError } from './import-errors.ts';
import {
	decodeImport,
	detectCompression,
	gunzip,
	skipByteOrderMarks,
	sniffCompression,
	unzip,
	zipContents,
	zipFileCount,
} from './import-file.ts';

const encoder = new TextEncoder();
const date = new Date('2026-01-02T03:04:05Z');

/** `bytes` as they arrive from the network. */
async function *arrive(bytes: Uint8Array, size = 100): AsyncGenerator<Uint8Array> {
	for (let offset = 0; offset < bytes.length; offset += size) {
		yield bytes.subarray(offset, offset + size);
	}
}

const textOf = async (chunks: AsyncIterable<Uint8Array>): Promise<string> => Buffer.concat(await Array.fromAsync(chunks)).toString();

async function imported(bytes: Uint8Array, charset: string | null, size?: number): Promise<string> {
	const chunks = await Array.fromAsync(decodeImport(arrive(bytes, size), charset));
	return chunks.join('');
}

async function dataOf(...args: Parameters<typeof zipContents>): Promise<string> {
	return textOf(await zipContents(...args));
}

async function errorOf(...args: Parameters<typeof zipContents>): Promise<string> {
	try {
		await zipContents(...args);
	} catch (error) {
		return (error as Error).message;
	}
	return '';
}

describe('detectCompression', () => {
	it.each([
		[[0x1F, 0x8B, 0], 'application/gzip'],
		[[0x42, 0x5A, 0x68], 'application/bzip2'],
		[[0x50, 0x4B, 0x03, 0x04], 'application/zip'],
		[[0x50, 0x4B, 0x03], 'none'],
		[[], 'none'],
	])('sniffs %j as %s', (bytes, type) => {
		expect(detectCompression(new Uint8Array(bytes))).toBe(type);
	});
});

describe('sniffCompression', () => {
	it('recognises a file whose first bytes arrive one by one, and gives them back', async () => {
		const packed = gzipSync('SELECT 1;');
		const { compression, chunks } = await sniffCompression(arrive(packed, 1));
		expect(compression).toBe('application/gzip');
		expect(await textOf(gunzip(chunks))).toBe('SELECT 1;');
		const short = await sniffCompression(arrive(encoder.encode('ab')));
		expect([short.compression, await textOf(short.chunks)]).toEqual(['none', 'ab']);
	});
});

describe('gunzip', () => {
	it('inflates a gzip upload, also one made of several parts', async () => {
		const text = 'SELECT 1;\n'.repeat(500);
		expect(await textOf(gunzip(arrive(Buffer.concat([gzipSync(text), gzipSync('SELECT 2;')]))))).toBe(`${text}SELECT 2;`);
	});

	it('reports a truncated file and passes on errors of the upload itself', async () => {
		const packed = gzipSync('SELECT 1;\n'.repeat(500));
		await expect(textOf(gunzip(arrive(packed.subarray(0, -8))))).rejects.toThrow(DamagedFileError);
		const aborted = async function *(): AsyncGenerator<Uint8Array> {
			yield packed.subarray(0, 20);
			throw new Error('connection lost');
		};
		await expect(textOf(gunzip(aborted()))).rejects.toThrow('connection lost');
	});
});

describe('zipContents', () => {
	it('returns the first entry of a plain archive', async () => {
		const zip = createZip([['dump.sql', encoder.encode('SELECT 1;')], ['other.txt', encoder.encode('x')]], date);
		expect(zipFileCount(zip)).toBe(2);
		expect(await dataOf(zip)).toBe('SELECT 1;');
	});

	it('finds the end of central directory record before an archive comment', async () => {
		const zip = createZip([['dump.sql', encoder.encode('SELECT 1;')]], date);
		const comment = encoder.encode('exported by hand');
		const commented = new Uint8Array([...zip, ...comment]);
		new DataView(commented.buffer).setUint16(zip.length - 2, comment.length, true);
		expect(zipFileCount(commented)).toBe(1);
		expect(await dataOf(commented)).toBe('SELECT 1;');
	});

	it('returns content.xml of an OpenDocument spreadsheet and the first match of a pattern', async () => {
		const ods = createZip([['mimetype', encoder.encode('application/vnd.oasis.opendocument.spreadsheet')], ['content.xml', encoder.encode('<x/>')]], date);
		expect(await dataOf(ods)).toBe('<x/>');
		const dump = 'SELECT 1; -- longer than any spreadsheet marker could be';
		expect(await dataOf(createZip([['dump.sql', encoder.encode(dump)]], date))).toBe(dump);
		const shapes = createZip([['a.txt', encoder.encode('x')], ['data/Points.SHP', encoder.encode('shape')]], date);
		expect(await dataOf(shapes, { pattern: /^.*\.shp$/i, source: String.raw`/^.*\.shp$/i` })).toBe('shape');
	});

	it('names the pattern it could not find, which also covers an empty or "0" entry', async () => {
		const zip = createZip([['a.txt', encoder.encode('x')], ['b.shp', encoder.encode('0')]], date);
		expect(await errorOf(zip, { pattern: /^.*\.shp$/i, source: 'SHP' })).toBe('Error in ZIP archive: Could not find "SHP"');
		const ods = createZip([['mimetype', encoder.encode('application/vnd.oasis.opendocument.spreadsheet')]], date);
		expect(await errorOf(ods)).toBe(String.raw`Error in ZIP archive: Could not find "/^content\.xml$/"`);
	});

	it('reports damaged and empty archives', async () => {
		await expect(zipContents(encoder.encode('PK\u{3}\u{4}garbage'))).rejects.toThrow(DamagedFileError);
		const misplaced = createZip([['a.sql', encoder.encode('SELECT 1;')]], date);
		const directory = new DataView(misplaced.buffer).getUint32(misplaced.length - 6, true);
		new DataView(misplaced.buffer).setUint32(directory + 42, misplaced.length - 5, true);
		await expect(zipContents(misplaced)).rejects.toThrow(DamagedFileError);
		expect(await errorOf(createZip([], date))).toBe('No files found inside ZIP archive!');
	});

	it('reads stored entries and rejects a broken central directory', async () => {
		const stored = createZip([['a.sql', encoder.encode('stored')]], date);
		// Flip the entry to method 0 (stored) with the raw bytes in place of the deflated ones.
		const view = new DataView(stored.buffer);
		const raw = encoder.encode('stored');
		const local = new Uint8Array([...stored.subarray(0, 30), ...encoder.encode('a.sql'), ...raw]);
		new DataView(local.buffer).setUint16(8, 0, true);
		new DataView(local.buffer).setUint32(18, raw.length, true);
		const central = Uint8Array.from(stored.subarray(view.getUint32(stored.length - 6, true), -22));
		new DataView(central.buffer).setUint16(10, 0, true);
		new DataView(central.buffer).setUint32(20, raw.length, true);
		const end = Uint8Array.from(stored.subarray(-22));
		new DataView(end.buffer).setUint32(16, local.length, true);
		expect(await dataOf(new Uint8Array([...local, ...central, ...end]))).toBe('stored');
		const broken = new Uint8Array([...local, ...encoder.encode('XXXX'), ...central.subarray(4), ...end]);
		await expect(zipContents(broken)).rejects.toThrow(DamagedFileError);
	});

	it('does not trust the size that an archive claims for a file', async () => {
		const zip = createZip([['a.sql', encoder.encode('x'.repeat(100))], ['b.shp', encoder.encode('0')]], date);
		const directory = new DataView(zip.buffer).getUint32(zip.length - 6, true);
		new DataView(zip.buffer).setUint32(directory + 24, 1, true);
		expect(await dataOf(zip)).toBe('x'.repeat(100));
	});
});

describe('unzip', () => {
	it('returns a small archive along with its first file', async () => {
		const zip = createZip([['a.sql', encoder.encode('SELECT 1;')], ['b.sql', encoder.encode('SELECT 2;')]], date);
		const { archive, chunks } = await unzip(arrive(zip));
		expect(zipFileCount(archive as Uint8Array)).toBe(2);
		expect(await textOf(chunks)).toBe('SELECT 1;');
	});

	it('reads the first file of an archive that is too large to keep', async () => {
		const content = randomBytes(17_000_000);
		const header = Buffer.from(createZip([['a.sql', encoder.encode('x')]], date).subarray(0, 35));
		const packed = await unzip(arrive(Buffer.concat([header, deflateRawSync(content, { level: 1 }), Buffer.from('PK')]), 1_000_000));
		expect(packed.archive).toBeNull();
		expect(content.equals(Buffer.concat(await Array.fromAsync(packed.chunks)))).toBe(true);
		// The same entry stored without compression.
		header.writeUInt16LE(0, 8);
		header.writeUInt32LE(content.length, 18);
		const stored = await unzip(arrive(Buffer.concat([header, content, Buffer.from('PK')]), 1_000_000));
		expect(content.equals(Buffer.concat(await Array.fromAsync(stored.chunks)))).toBe(true);
		const cut = await unzip(arrive(Buffer.concat([header, content.subarray(0, -1)]), 1_000_000));
		await expect(Array.fromAsync(cut.chunks)).rejects.toThrow(DamagedFileError);
		// Written to a stream, a stored entry has no size to stop at, which must not import as an empty file.
		header.writeUInt16LE(8, 6);
		header.writeUInt32LE(0, 18);
		await expect(unzip(arrive(Buffer.concat([header, content]), 1_000_000))).rejects.toThrow(ImportFileError);
	});
});

describe('decoding the upload', () => {
	it('drops UTF-8 and UTF-16 byte order marks', () => {
		expect([...skipByteOrderMarks(new Uint8Array([0xEF, 0xBB, 0xBF, 0x41]))]).toEqual([0x41]);
		expect([...skipByteOrderMarks(new Uint8Array([0xFF, 0xFE, 0x41]))]).toEqual([0x41]);
		expect([...skipByteOrderMarks(new Uint8Array([0xFE, 0xFF, 0x41]))]).toEqual([0x41]);
	});

	it('drops the mark only at the start, even when it arrives in pieces', async () => {
		const text = `\u{FEFF}é${'x'.repeat(600000)}\u{FEFF}y`;
		expect(await imported(encoder.encode(text), null, 1)).toBe(text.slice(1));
	});

	it('converts from the chosen charset and falls back to UTF-8 for unknown ones', async () => {
		expect(await imported(new Uint8Array([0xE9, 0x74, 0xE9]), 'iso-8859-1')).toBe('été');
		expect(await imported(new Uint8Array([0x61]), 'no-such-charset')).toBe('a');
	});

	it('keeps characters whole that are split between chunks', async () => {
		const text = 'é\u{1F600}漢'.repeat(200000);
		const chunks = await Array.fromAsync(decodeImport(arrive(encoder.encode(text), 1_000_001), null));
		expect(chunks.length).toBeGreaterThan(2);
		expect(chunks.join('')).toBe(text);
	});
});
