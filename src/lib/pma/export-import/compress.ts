// The gzip and zip writers export uses: gzencode() and ZipExtension::createFile(), on a zlib-identical deflate so the bytes match PHP's.

import { crc32 as updateCrc32 } from 'node:zlib';

import { zlibDeflateRaw } from './zlib-deflate.ts';

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
	let crc = index;
	for (let bit = 0; bit < 8; bit++) {
		crc = (crc & 1) === 1 ? (0xED_B8_83_20 ^ (crc >>> 1)) : crc >>> 1;
	}
	return crc >>> 0;
});

/** PHP's crc32(). */
export function crc32(bytes: Uint8Array): number {
	let crc = 0xFF_FF_FF_FF;
	for (const byte of bytes) {
		crc = CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
	}
	return (crc ^ 0xFF_FF_FF_FF) >>> 0;
}

function concat(parts: Uint8Array[]): Uint8Array {
	const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		result.set(part, offset);
		offset += part.length;
	}
	return result;
}

function le32(value: number): Uint8Array {
	return new Uint8Array([value & 0xFF, (value >>> 8) & 0xFF, (value >>> 16) & 0xFF, (value >>> 24) & 0xFF]);
}

function le16(value: number): Uint8Array {
	return new Uint8Array([value & 0xFF, (value >>> 8) & 0xFF]);
}

/** gzencode(): a gzip member with no file name, mtime 0 and the Unix OS byte, like PHP's zlib. */
export function gzencode(bytes: Uint8Array): Uint8Array {
	const header = new Uint8Array([0x1F, 0x8B, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]);
	return concat([header, zlibDeflateRaw(bytes), le32(crc32(bytes)), le32(bytes.length)]);
}

/** The MS-DOS date and time ZipExtension::createFile() stamps on every entry, from getdate() in the server's zone (UTC). */
export function dosTime(date: Date): number {
	if (date.getUTCFullYear() < 1980) {
		return (1 << 21) | (1 << 16);
	}
	return (((date.getUTCFullYear() - 1980) << 25) | ((date.getUTCMonth() + 1) << 21) | (date.getUTCDate() << 16)
		| (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1)) >>> 0;
}

// General purpose bit 3: the sizes follow the data, because they are not known when a streamed entry starts.
const SIZES_FOLLOW = 0x08;

interface ZipEntry {
	name: Uint8Array;
	/** SIZES_FOLLOW or 0. */
	flags: number;
	offset: number;
	crc: number;
	compressedSize: number;
	size: number;
}

const zipEntryName = (name: string): Uint8Array => new TextEncoder().encode(name.replaceAll('\\', '/'));

const zipSizes = ({ crc, compressedSize, size }: ZipEntry): Uint8Array => concat([le32(crc), le32(compressedSize), le32(size)]);

function zipLocalHeader(entry: ZipEntry, time: Uint8Array): Uint8Array {
	return concat([new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00, entry.flags, 0x00, 0x08, 0x00]), time, zipSizes(entry), le16(entry.name.length), le16(0), entry.name]);
}

/** The central directory and its end record. */
function zipDirectory(entries: ZipEntry[], time: Uint8Array, offset: number): Uint8Array {
	const directory = concat(entries.map(entry => concat([
		new Uint8Array([0x50, 0x4B, 0x01, 0x02, 0x00, 0x00, 0x14, 0x00, entry.flags, 0x00, 0x08, 0x00]),
		time,
		zipSizes(entry),
		le16(entry.name.length),
		le16(0),
		le16(0),
		le16(0),
		le16(0),
		le32(32),
		le32(entry.offset),
		entry.name,
	])));
	return concat([
		directory,
		new Uint8Array([0x50, 0x4B, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00]),
		le16(entries.length),
		le16(entries.length),
		le32(directory.length),
		le32(offset),
		new Uint8Array([0x00, 0x00]),
	]);
}

/** ZipExtension::createFile() for named entries. */
export function createZip(files: [string, Uint8Array][], date: Date): Uint8Array {
	const time = le32(dosTime(date));
	const sections: Uint8Array[] = [];
	const entries: ZipEntry[] = [];
	let offset = 0;
	for (const [name, data] of files) {
		const compressed = zlibDeflateRaw(data);
		const entry = { name: zipEntryName(name), flags: 0, offset, crc: crc32(data), compressedSize: compressed.length, size: data.length };
		const header = zipLocalHeader(entry, time);
		entries.push(entry);
		sections.push(header, compressed);
		offset += header.length + compressed.length;
	}
	return concat([...sections, zipDirectory(entries, time, offset)]);
}

/** A file written piece by piece while the browser is already downloading it. */
export interface FileStream {
	readonly readable: ReadableStream<Uint8Array<ArrayBuffer>>;
	/** `part` says which file of a zip with several the bytes belong to; the other formats ignore it. */
	write(bytes: Uint8Array<ArrayBuffer>, part: string): Promise<void>;
	close(): Promise<void>;
	/** Breaks the download off, so the browser reports a failure instead of keeping half a file. */
	abort(reason: unknown): Promise<void>;
}

type FileWriter = WritableStreamDefaultWriter<BufferSource>;

/** Passes compressed bytes to `send` as they appear. */
class Compressor {
	private readonly writer: FileWriter;
	private readonly copied: Promise<void>;
	private sending: Promise<void> = Promise.resolve();

	constructor(format: 'deflate-raw' | 'gzip', private readonly send: (bytes: Uint8Array) => Promise<void>) {
		const { readable, writable } = new CompressionStream(format);
		this.writer = writable.getWriter();
		this.copied = this.copy(readable);
		// close() reports the failure; until then it must not count as unhandled.
		this.copied.catch(() => {});
	}

	private async copy(readable: ReadableStream<Uint8Array>): Promise<void> {
		const reader = readable.getReader();
		try {
			for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
				this.sending = this.send(chunk.value);
				await this.sending;
			}
		} catch (error) {
			// Nothing reads the compressed bytes any more, so without this a waiting write() would never continue.
			await reader.cancel(error);
			throw error;
		}
	}

	/** Waits for the download too: CompressionStream takes everything at once, so a slow browser would fill the memory. */
	async write(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
		await this.writer.write(bytes);
		await this.sending;
	}

	async close(): Promise<void> {
		await Promise.all([this.writer.close(), this.copied]);
	}
}

/** An uncompressed or gzip-compressed file. */
export class SingleFileStream implements FileStream {
	private readonly writer: FileWriter;
	private readonly compressor: Compressor | undefined;
	readonly readable: FileStream['readable'];

	constructor(gzip: boolean) {
		const output = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>();
		this.readable = output.readable;
		const writer = output.writable.getWriter();
		this.writer = writer as FileWriter;
		if (gzip) {
			this.compressor = new Compressor('gzip', bytes => writer.write(bytes as Uint8Array<ArrayBuffer>));
		}
	}

	write(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
		return (this.compressor ?? this.writer).write(bytes);
	}

	async close(): Promise<void> {
		await this.compressor?.close();
		await this.writer.close();
	}

	abort(reason: unknown): Promise<void> {
		return this.writer.abort(reason);
	}
}

/** A zip whose entries are compressed as they are written; bytes for a new part finish the entry before it. */
export class ZipFileStream implements FileStream {
	private readonly writer: FileWriter;
	private readonly time: Uint8Array;
	private readonly entries: ZipEntry[] = [];
	private offset = 0;
	private open: { part: string; entry: ZipEntry; compressor: Compressor; } | undefined;
	readonly readable: FileStream['readable'];

	constructor(date: Date, private readonly entryName: (part: string) => string) {
		const output = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>();
		this.readable = output.readable;
		this.writer = output.writable.getWriter() as FileWriter;
		this.time = le32(dosTime(date));
	}

	private async send(bytes: Uint8Array): Promise<void> {
		this.offset += bytes.length;
		await this.writer.write(bytes as Uint8Array<ArrayBuffer>);
	}

	private async startEntry(part: string): Promise<NonNullable<typeof this.open>> {
		const entry = { name: zipEntryName(this.entryName(part)), flags: SIZES_FOLLOW, offset: this.offset, crc: 0, compressedSize: 0, size: 0 };
		this.entries.push(entry);
		await this.send(zipLocalHeader(entry, this.time));
		const compressor = new Compressor('deflate-raw', async (bytes) => {
			entry.compressedSize += bytes.length;
			await this.send(bytes);
		});
		this.open = { part, entry, compressor };
		return this.open;
	}

	private async finishEntry(): Promise<void> {
		if (this.open === undefined) {
			return;
		}
		const { entry, compressor } = this.open;
		this.open = undefined;
		await compressor.close();
		await this.send(concat([new Uint8Array([0x50, 0x4B, 0x07, 0x08]), zipSizes(entry)]));
	}

	async write(bytes: Uint8Array<ArrayBuffer>, part: string): Promise<void> {
		if (this.open?.part !== part) {
			await this.finishEntry();
		}
		const { entry, compressor } = this.open ?? await this.startEntry(part);
		entry.crc = updateCrc32(bytes, entry.crc);
		entry.size += bytes.length;
		await compressor.write(bytes);
	}

	async close(): Promise<void> {
		await this.finishEntry();
		await this.send(zipDirectory(this.entries, this.time, this.offset));
		await this.writer.close();
	}

	abort(reason: unknown): Promise<void> {
		return this.writer.abort(reason);
	}
}

/** ZipExtension::createFile() with an array of dumps: "db.sql" becomes "db_<key>.sql" for each part. */
export function separateFileNames(name: string, keys: string[]): string[] {
	const dot = name.indexOf('.');
	const extension = dot === -1 ? name : name.slice(dot);
	return keys.map(key => name.replaceAll(extension, () => `_${key}${extension}`));
}
