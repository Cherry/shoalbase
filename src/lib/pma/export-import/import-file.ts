// The uploaded file side of an import: File::open() compression handling, ZipExtension::getContents() and Import::getNextChunk() decoding.
// Everything works on chunks, since an unpacked file may be far larger than the memory of a Worker.
import { type Transform, pipeline } from 'node:stream';
import { createGunzip, createInflateRaw } from 'node:zlib';

import { DamagedFileError, ImportFileError } from './import-errors.ts';
import { collectBytes } from '../../multipart.ts';

export type Compression = 'application/bzip2' | 'application/gzip' | 'application/zip' | 'none';

type Chunks = AsyncIterable<Uint8Array>;

const CHUNK_SIZE = 524288;

/** Archives up to this size are kept in memory, as their directory is at the end of the file. */
const ARCHIVE_LIMIT = 16_777_216;

const LOCAL_HEADER_SIZE = 30;

// The flag of an entry whose size is only written after its content.
const SIZE_FOLLOWS = 8;

/** Util::getCompressionMimeType(): sniffed from the first bytes. */
export function detectCompression(bytes: Uint8Array): Compression {
	if (bytes.length >= 2 && bytes[0] === 0x1F && bytes[1] === 0x8B) {
		return 'application/gzip';
	}
	if (bytes.length >= 3 && bytes[0] === 0x42 && bytes[1] === 0x5A && bytes[2] === 0x68) {
		return 'application/bzip2';
	}
	if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4B && bytes[2] === 0x03 && bytes[3] === 0x04) {
		return 'application/zip';
	}
	return 'none';
}

/** Reads at least `size` bytes into `head`, unless the data ends before that; `rest` is what follows. */
async function peek(chunks: Chunks, size: number): Promise<{ head: Buffer; complete: boolean; rest: AsyncIterator<Uint8Array>; }> {
	const rest = chunks[Symbol.asyncIterator]();
	const kept: Uint8Array[] = [];
	let length = 0;
	while (length < size) {
		const next = await rest.next();
		if (next.done) {
			return { head: Buffer.concat(kept, length), complete: true, rest };
		}
		kept.push(next.value);
		length += next.value.length;
	}
	return { head: Buffer.concat(kept, length), complete: false, rest };
}

async function *join(head: Uint8Array, rest: AsyncIterator<Uint8Array>): AsyncGenerator<Uint8Array> {
	yield head;
	for (let next = await rest.next(); !next.done; next = await rest.next()) {
		yield next.value;
	}
}

/** The compression of a file, and all of its data again. */
export async function sniffCompression(chunks: Chunks): Promise<{ compression: Compression; chunks: AsyncGenerator<Uint8Array>; }> {
	const { head, rest } = await peek(chunks, 4);
	return { compression: detectCompression(head), chunks: join(head, rest) };
}

async function *unpack(chunks: Chunks, transform: Transform): AsyncGenerator<Uint8Array> {
	try {
		yield* pipeline(chunks, transform, () => {});
	} catch (error) {
		if (String((error as NodeJS.ErrnoException).code).startsWith('Z_')) {
			throw new DamagedFileError();
		}
		throw error;
	}
}

/** gzread() of the whole file, including files made of several gzip parts. */
export function gunzip(chunks: Chunks): AsyncGenerator<Uint8Array> {
	return unpack(chunks, createGunzip());
}

interface ZipEntry {
	name: string;
	method: number;
	compressedSize: number;
	size: number;
	localOffset: number;
}

// ZipArchive::open() reads the central directory, whose order getFromIndex() follows.
function zipEntries(bytes: Uint8Array): ZipEntry[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let end = -1;
	for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 22 - 0xFF_FF); index--) {
		if (view.getUint32(index, true) === 0x06_05_4B_50) {
			end = index;
			break;
		}
	}
	if (end === -1) {
		throw new DamagedFileError();
	}
	const count = view.getUint16(end + 10, true);
	let offset = view.getUint32(end + 16, true);
	const entries: ZipEntry[] = [];
	const decoder = new TextDecoder();
	for (let index = 0; index < count; index++) {
		if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02_01_4B_50) {
			throw new DamagedFileError();
		}
		const nameLength = view.getUint16(offset + 28, true);
		entries.push({
			name: decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength)),
			method: view.getUint16(offset + 10, true),
			compressedSize: view.getUint32(offset + 20, true),
			size: view.getUint32(offset + 24, true),
			localOffset: view.getUint32(offset + 42, true),
		});
		offset += 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
	}
	return entries;
}

/** Where the data of the entry whose local header is at the start of `bytes` begins. */
function dataOffset(bytes: Uint8Array): number {
	if (bytes.length < LOCAL_HEADER_SIZE) {
		throw new DamagedFileError();
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return LOCAL_HEADER_SIZE + view.getUint16(26, true) + view.getUint16(28, true);
}

async function *one(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
	yield bytes;
}

function zipEntryData(bytes: Uint8Array, entry: ZipEntry): AsyncGenerator<Uint8Array> {
	const local = bytes.subarray(entry.localOffset);
	const start = dataOffset(local);
	const data = one(local.subarray(start, start + entry.compressedSize));
	if (entry.method === 0) {
		return data;
	}
	return unpack(data, createInflateRaw());
}

const ODS_MEDIA_TYPE = 'application/vnd.oasis.opendocument.spreadsheet';

/** The content of an entry that is short enough to be a marker, or null for longer ones. */
async function shortContent(bytes: Uint8Array, entry: ZipEntry): Promise<string | null> {
	if (entry.size > ODS_MEDIA_TYPE.length) {
		return null;
	}
	const content = await collectBytes(zipEntryData(bytes, entry), ODS_MEDIA_TYPE.length);
	return content.bytes === null ? null : new TextDecoder().decode(content.bytes);
}

/** ZipExtension::getNumberOfFiles(). */
export function zipFileCount(bytes: Uint8Array): number {
	return zipEntries(bytes).length;
}

/** A specific entry to extract: the pattern, and how upstream writes it in its error. */
export interface ZipEntryPattern {
	pattern: RegExp;
	source: string;
}

/** ZipExtension::getContents(): the first file, the first one matching `entry`, or content.xml of an OpenDocument spreadsheet. */
export async function zipContents(bytes: Uint8Array, entry: ZipEntryPattern | null = null): Promise<AsyncGenerator<Uint8Array>> {
	const entries = zipEntries(bytes);
	if (entries.length === 0) {
		throw new ImportFileError('No files found inside ZIP archive!');
	}
	let specific = entry;
	if (await shortContent(bytes, entries[0]) === ODS_MEDIA_TYPE) {
		specific = { pattern: /^content\.xml$/, source: String.raw`/^content\.xml$/` };
	}
	if (specific === null) {
		return zipEntryData(bytes, entries[0]);
	}
	const { pattern, source } = specific;
	const match = entries.find(candidate => pattern.test(candidate.name));
	const content = match === undefined ? '' : await shortContent(bytes, match);
	// empty($fileData) also rejects a matching entry that is empty or just "0".
	if (match === undefined || content === '' || content === '0') {
		throw new ImportFileError(`Error in ZIP archive: Could not find "${source}"`);
	}
	return zipEntryData(bytes, match);
}

async function *take(chunks: Chunks, size: number): AsyncGenerator<Uint8Array> {
	let left = size;
	for await (const chunk of chunks) {
		yield chunk.subarray(0, left);
		left -= chunk.length;
		if (left <= 0) {
			return;
		}
	}
	throw new DamagedFileError();
}

/** The file inside a zip upload, and the archive itself when it is small enough to search for other files. */
export async function unzip(chunks: Chunks): Promise<{ archive: Uint8Array | null; chunks: AsyncGenerator<Uint8Array>; }> {
	const { head, complete, rest } = await peek(chunks, ARCHIVE_LIMIT);
	if (complete) {
		return { archive: head, chunks: await zipContents(head) };
	}
	// Without the directory only the first file can be found, which is the one that phpMyAdmin imports too.
	const data = join(head.subarray(dataOffset(head)), rest);
	if (head.readUInt16LE(8) === 0) {
		if ((head.readUInt16LE(6) & SIZE_FOLLOWS) !== 0) {
			throw new ImportFileError('This ZIP archive does not say how long its uncompressed file is. Compress the file, or upload it without the archive.');
		}
		return { archive: null, chunks: take(data, head.readUInt32LE(18)) };
	}
	return { archive: null, chunks: unpack(data, createInflateRaw()) };
}

/** Import::skipByteOrderMarksFromContents(). */
export function skipByteOrderMarks(bytes: Uint8Array): Uint8Array {
	if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
		return bytes.subarray(3);
	}
	if ((bytes[0] === 0xFE && bytes[1] === 0xFF) || (bytes[0] === 0xFF && bytes[1] === 0xFE)) {
		return bytes.subarray(2);
	}
	return bytes;
}

// The network and the decompressors deliver small pieces, and the importers search an unfinished statement again for every piece.
async function *regroup(chunks: Chunks): AsyncGenerator<Uint8Array> {
	let pending: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of chunks) {
		for (let offset = 0; offset < chunk.length; offset += CHUNK_SIZE) {
			const part = chunk.subarray(offset, offset + CHUNK_SIZE);
			pending.push(part);
			size += part.length;
			if (!(size >= CHUNK_SIZE)) {
				continue;
			}

			yield Buffer.concat(pending, size);
			pending = [];
			size = 0;
		}
	}
	yield Buffer.concat(pending, size);
}

function charsetDecoder(charset: string): TextDecoder | null {
	try {
		return new TextDecoder(charset);
	} catch {
		return null;
	}
}

/** The file as text: converted from its charset (Encoding::convertString()), or UTF-8 without a byte order mark. */
export async function *decodeImport(chunks: Chunks, charset: string | null): AsyncGenerator<string> {
	// An encoding the runtime lacks falls back to the bytes as UTF-8.
	const converter = charset === null ? null : charsetDecoder(charset);
	const decoder = converter ?? new TextDecoder('utf-8', { ignoreBOM: true });
	let skipMark = converter === null;
	for await (const chunk of regroup(chunks)) {
		yield decoder.decode(skipMark ? skipByteOrderMarks(chunk) : chunk, { stream: true });
		skipMark = false;
	}
	yield decoder.decode();
}
