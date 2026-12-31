// Raw bytes inside export text: binary column values (one char per byte) travel as lone surrogates until the file is encoded.

// Bytes 0x80-0xFF map to U+DC80-U+DCFF. Decoded UTF-8 never contains these alone, so no text can be mistaken for a byte.
const BYTE_BASE = 0xDC_00;

/** Marks the high bytes of a byte string (as the DBI decodes binary columns) so encodeOutput() writes them back unchanged. */
export function escapeBinary(bytes: string): string {
	return bytes.replaceAll(/[\u{80}-\u{FF}]/gu, character => String.fromCodePoint(BYTE_BASE + (character.codePointAt(0) as number)));
}

/** UTF-8 encodes export text, turning the characters escapeBinary() made back into single bytes. */
export function encodeOutput(text: string): Uint8Array<ArrayBuffer> {
	const encoder = new TextEncoder();
	const parts = text.split(/([\u{DC80}-\u{DCFF}]+)/u);
	const chunks = parts.map((part, index) => {
		if (index % 2 === 0) {
			return encoder.encode(part);
		}
		return Uint8Array.from(part, character => (character.codePointAt(0) as number) - BYTE_BASE);
	});
	const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.length;
	}
	return result;
}

/** Export text as htmlspecialchars() without ENT_SUBSTITUTE reads it: the decoded UTF-8, or '' when the bytes are not valid UTF-8. */
export function validUtf8OrEmpty(text: string): string {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(encodeOutput(text));
	} catch {
		return '';
	}
}

/** The code point of a well-formed UTF-8 sequence, or null for overlong forms, surrogates and values past U+10FFFF. */
function sequenceCodePoint(sequence: Uint8Array): number | null {
	if (sequence.length === 1) {
		return sequence[0];
	}
	let codePoint = sequence[0] & (0xFF >> (sequence.length + 1));
	for (const byte of sequence.subarray(1)) {
		codePoint = (codePoint << 6) | (byte & 0x3F);
	}
	const surrogate = codePoint >= 0xD8_00 && codePoint <= 0xDF_FF;
	const smallest = sequence.length === 4 ? 0x1_00_00 : 0x8_00;
	// Two-byte sequences cannot be overlong here, because 0xC0 and 0xC1 are no lead bytes.
	if (surrogate || codePoint > 0x10_FF_FF || (sequence.length > 2 && codePoint < smallest)) {
		return null;
	}
	return codePoint;
}

/** What PHP's htmlspecialchars() with ENT_SUBSTITUTE sees in a byte string: valid UTF-8 decoded, invalid bytes as U+FFFD. */
export function substituteInvalid(bytes: string): string {
	if (!/[\u{80}-\u{FF}]/u.test(bytes)) {
		return bytes;
	}
	const data = Uint8Array.from(bytes, character => (character.codePointAt(0) as number) & 0xFF);
	const lead = (byte: number | undefined): boolean => byte === undefined || byte < 0x80 || (byte >= 0xC2 && byte <= 0xF4);
	const trail = (byte: number | undefined): boolean => byte !== undefined && byte >= 0x80 && byte <= 0xBF;
	let text = '';
	let position = 0;
	// php_next_utf8_char(): how many bytes one replacement character swallows differs from TextDecoder's rules.
	const fail = (length: number): void => {
		text += '\u{FFFD}';
		position += length;
	};
	// The length of the invalid sequence: up to the first byte that could start a new character.
	const failure = (size: number): number => {
		for (let offset = 1; offset < size; offset++) {
			if (position + offset >= data.length || lead(data[position + offset])) {
				return offset;
			}
		}
		return size;
	};
	while (position < data.length) {
		const byte = data[position];
		let size = 4;
		if (byte < 0x80) {
			size = 1;
		} else if (byte < 0xC2 || byte > 0xF4) {
			fail(1);
			continue;
		} else if (byte < 0xE0) {
			size = 2;
		} else if (byte < 0xF0) {
			size = 3;
		}
		const sequence = data.subarray(position, position + size);
		if (sequence.length < size || !sequence.subarray(1).every(next => trail(next))) {
			fail(failure(size));
			continue;
		}
		const codePoint = sequenceCodePoint(sequence);
		if (codePoint === null) {
			fail(size);
		} else {
			text += String.fromCodePoint(codePoint);
			position += size;
		}
	}
	return text;
}

/** A byte array as a byte string, one char per byte like the DBI's binary columns. */
export function bytesToString(bytes: Uint8Array): string {
	let text = '';
	for (let start = 0; start < bytes.length; start += 8192) {
		text += String.fromCodePoint(...bytes.subarray(start, start + 8192));
	}
	return text;
}
