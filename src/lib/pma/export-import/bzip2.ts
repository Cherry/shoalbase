// A bzip2 decoder for .bz2 imports, which the PHP image reads with bzread(): Huffman and MTF decoding, inverse BWT and the run-length stage.
import { DamagedFileError } from './import-errors.ts';

const BLOCK_MAGIC = 0x31_41_59_26_53_59;
const END_MAGIC = 0x17_72_45_38_50_90;
const GROUP_SIZE = 50;
const MAX_CODE_LENGTH = 20;

/** More than any block takes: 900,000 symbols of 20 bits, 32,767 selectors and the tables. */
const MAX_BLOCK_INPUT = 2_500_000;
const OUTPUT_SIZE = 262144;

/** Reads bits most significant first. */
class BitReader {
	private bytes: Uint8Array = new Uint8Array();
	private offset = 0;
	private buffer = 0;
	private available = 0;
	private complete = false;

	constructor(private readonly chunks: AsyncIterator<Uint8Array>) {}

	/** Makes sure that `size` more bytes can be read, or all that are left. */
	async fill(size: number): Promise<void> {
		const pending = [this.bytes.subarray(this.offset)];
		let length = pending[0].length;
		while (length < size && !this.complete) {
			const next = await this.chunks.next();
			if (next.done) {
				this.complete = true;
			} else {
				pending.push(next.value);
				length += next.value.length;
			}
		}
		if (pending.length > 1) {
			this.bytes = Buffer.concat(pending, length);
			this.offset = 0;
		}
	}

	/** Up to 24 bits. */
	bits(count: number): number {
		while (this.available < count) {
			if (this.offset >= this.bytes.length) {
				throw new DamagedFileError();
			}
			this.buffer = (this.buffer << 8) | this.bytes[this.offset++];
			this.available += 8;
		}
		this.available -= count;
		return (this.buffer >>> this.available) & ((1 << count) - 1);
	}

	/** Moves to the next whole byte and says whether a stream starts there, with "BZh" and its level. */
	atStream(): boolean {
		// bits() never reads a byte ahead, so only the rest of the current one is dropped.
		this.available = 0;
		return /^BZh[1-9]$/.test(String.fromCodePoint(...this.bytes.subarray(this.offset, this.offset + 4)));
	}
}

interface HuffmanTable {
	minLength: number;
	maxLength: number;
	limit: number[];
	base: number[];
	perm: number[];
}

// hbCreateDecodeTables() of the reference implementation.
function huffmanTable(lengths: number[]): HuffmanTable {
	const minLength = Math.min(...lengths);
	const maxLength = Math.max(...lengths);
	const perm: number[] = [];
	for (let length = minLength; length <= maxLength; length++) {
		for (const [symbol, symbolLength] of lengths.entries()) {
			if (symbolLength === length) {
				perm.push(symbol);
			}
		}
	}
	const base = Array.from({ length: MAX_CODE_LENGTH + 2 }, () => 0);
	for (const length of lengths) {
		base[length + 1]++;
	}
	for (let index = 1; index < base.length; index++) {
		base[index] += base[index - 1];
	}
	const limit = Array.from({ length: MAX_CODE_LENGTH + 1 }, () => 0);
	let code = 0;
	for (let length = minLength; length <= maxLength; length++) {
		code += base[length + 1] - base[length];
		limit[length] = code - 1;
		code *= 2;
	}
	for (let length = minLength + 1; length <= maxLength; length++) {
		base[length] = ((limit[length - 1] + 1) * 2) - base[length];
	}
	return { minLength, maxLength, limit, base, perm };
}

function decodeSymbol(reader: BitReader, table: HuffmanTable): number {
	let length = table.minLength;
	let code = reader.bits(length);
	while (code > table.limit[length]) {
		length++;
		if (length > table.maxLength) {
			throw new DamagedFileError();
		}
		code = (code * 2) + reader.bits(1);
	}
	return table.perm[code - table.base[length]];
}

// The symbol map: which byte values occur in the block.
function readSymbols(reader: BitReader): number[] {
	const used = reader.bits(16);
	const symbols: number[] = [];
	for (let high = 0; high < 16; high++) {
		if ((used & (0x80_00 >>> high)) === 0) {
			continue;
		}
		const low = reader.bits(16);
		for (let bit = 0; bit < 16; bit++) {
			if ((low & (0x80_00 >>> bit)) !== 0) {
				symbols.push((high * 16) + bit);
			}
		}
	}
	if (symbols.length === 0) {
		throw new DamagedFileError();
	}
	return symbols;
}

// The Huffman tables of a block and which table each group of 50 symbols uses.
function readTables(reader: BitReader, alphabetSize: number): { tables: HuffmanTable[]; selectors: number[]; } {
	const groups = reader.bits(3);
	const selectorCount = reader.bits(15);
	if (groups < 2 || groups > 6 || selectorCount === 0) {
		throw new DamagedFileError();
	}
	const order = Array.from({ length: groups }, (_, index) => index);
	const selectors: number[] = [];
	for (let index = 0; index < selectorCount; index++) {
		let position = 0;
		while (reader.bits(1) === 1) {
			position++;
			if (position >= groups) {
				throw new DamagedFileError();
			}
		}
		const [group] = order.splice(position, 1);
		order.unshift(group);
		selectors.push(group);
	}
	const tables: HuffmanTable[] = [];
	for (let group = 0; group < groups; group++) {
		const lengths: number[] = [];
		let length = reader.bits(5);
		for (let symbol = 0; symbol < alphabetSize; symbol++) {
			for (;;) {
				if (length < 1 || length > MAX_CODE_LENGTH) {
					throw new DamagedFileError();
				}
				if (reader.bits(1) === 0) {
					break;
				}
				length += reader.bits(1) === 1 ? -1 : 1;
			}
			lengths.push(length);
		}
		tables.push(huffmanTable(lengths));
	}
	return { tables, selectors };
}

// The inverse Burrows-Wheeler transform, with the links packed above each byte as the reference does.
function *inverseBwt(block: Uint8Array, origin: number): Generator<number> {
	const starts = new Uint32Array(257);
	for (const byte of block) {
		starts[byte + 1]++;
	}
	for (let byte = 1; byte < 257; byte++) {
		starts[byte] += starts[byte - 1];
	}
	const links = Uint32Array.from(block);
	for (const [index, element] of block.entries()) {
		links[starts[element]++] |= index << 8;
	}
	let position = links[origin] >>> 8;
	for (let index = 0; index < block.length; index++) {
		position = links[position];
		yield position & 0xFF;
		position >>>= 8;
	}
}

interface Block {
	data: Uint8Array;
	origin: number;
	crc: number;
}

/** One block as it was before the transform was undone, or null at the end of the stream. */
function readBlock(reader: BitReader, blockSize: number): Block | null {
	const magic = (reader.bits(24) * 0x1_00_00_00) + reader.bits(24);
	const crcHigh = reader.bits(16);
	const crcLow = reader.bits(16);
	if (magic === END_MAGIC) {
		return null;
	}
	// Randomised blocks have not been written since 1999, so that flag means damage too.
	if (magic !== BLOCK_MAGIC || reader.bits(1) === 1) {
		throw new DamagedFileError();
	}
	const origin = reader.bits(24);
	const symbols = readSymbols(reader);
	const alphabetSize = symbols.length + 2;
	const { tables, selectors } = readTables(reader, alphabetSize);
	const moveToFront = [...symbols];
	const block = new Uint8Array(blockSize);
	let size = 0;
	let groupLeft = 0;
	let groupIndex = -1;
	let table = tables[0];
	let run = 0;
	let runWeight = 1;
	for (;;) {
		if (groupLeft === 0) {
			groupIndex++;
			if (groupIndex >= selectors.length) {
				throw new DamagedFileError();
			}
			table = tables[selectors[groupIndex]];
			groupLeft = GROUP_SIZE;
		}
		groupLeft--;
		const symbol = decodeSymbol(reader, table);
		// RUNA and RUNB spell a run length of the front symbol in bijective base 2.
		if (symbol <= 1) {
			run += runWeight * (symbol + 1);
			runWeight *= 2;
			continue;
		}
		if (run > 0) {
			if (size + run > blockSize) {
				throw new DamagedFileError();
			}
			block.fill(moveToFront[0], size, size + run);
			size += run;
			run = 0;
			runWeight = 1;
		}
		if (symbol === alphabetSize - 1) {
			break;
		}
		if (size === blockSize) {
			throw new DamagedFileError();
		}
		const front = moveToFront[symbol - 1];
		moveToFront.copyWithin(1, 0, symbol - 1);
		moveToFront[0] = front;
		block[size++] = front;
	}
	if (origin >= size) {
		throw new DamagedFileError();
	}
	return { data: block.subarray(0, size), origin, crc: (crcHigh * 0x1_00_00) + crcLow };
}

// bzip2 uses the CRC-32 of zlib with the bits in the opposite order.
const CRC_TABLE = Int32Array.from({ length: 256 }, (_, byte) => {
	let crc = byte << 24;
	for (let bit = 0; bit < 8; bit++) {
		crc = crc < 0 ? (crc << 1) ^ 0x04_C1_1D_B7 : crc << 1;
	}
	return crc;
});

/** Undoes the transform and the first run-length stage: four equal bytes are followed by how many more copies of that byte follow. */
function *expandBlock({ data, origin, crc: expected }: Block): Generator<Uint8Array> {
	let output = new Uint8Array(OUTPUT_SIZE);
	let size = 0;
	let crc = -1;
	let last = -1;
	let same = 0;
	for (const byte of inverseBwt(data, origin)) {
		let copies = 1;
		if (same === 4) {
			copies = byte;
			same = 0;
		} else {
			same = byte === last ? same + 1 : 1;
			last = byte;
		}
		if (size + copies > OUTPUT_SIZE) {
			yield output.subarray(0, size);
			output = new Uint8Array(OUTPUT_SIZE);
			size = 0;
		}
		for (let copy = 0; copy < copies; copy++) {
			output[size++] = last;
			crc = (crc << 8) ^ CRC_TABLE[(crc >>> 24) ^ last];
		}
		if (same === 0) {
			last = -1;
		}
	}
	if ((~crc >>> 0) !== expected) {
		throw new DamagedFileError();
	}
	yield output.subarray(0, size);
}

/** bzread() of the whole file with all its streams, as parallel compressors write several. Like the bzip2 tool, it ignores other data after a stream. */
export async function *bunzip2(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
	const reader = new BitReader(chunks[Symbol.asyncIterator]());
	await reader.fill(MAX_BLOCK_INPUT);
	if (!reader.atStream()) {
		throw new DamagedFileError();
	}
	do {
		reader.bits(24);
		const level = reader.bits(8) - 0x30;
		for (let block = readBlock(reader, level * 100000); block !== null; block = readBlock(reader, level * 100000)) {
			yield* expandBlock(block);
			await reader.fill(MAX_BLOCK_INPUT);
		}
	} while (reader.atStream());
}
