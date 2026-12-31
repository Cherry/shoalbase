// A multipart/form-data reader that can hand over the last file while it is still being uploaded, which request.formData() cannot.

const HEADER_LIMIT = 16384;

/** The request holds more than the reader may keep in memory. */
export class BodyTooLargeError extends Error {}

/** The body ended early or is not multipart data, such as when the browser went away during an upload. */
export class BrokenBodyError extends Error {}

/** A file that was read completely. */
export class UploadedFile {
	constructor(
		readonly name: string,
		/** The size as sent. Files over the limit keep their size but not their content. */
		readonly size: number,
		readonly bytes: Uint8Array,
	) {}

	get isTruncated(): boolean {
		return this.bytes.length < this.size;
	}

	async *chunks(): AsyncGenerator<Uint8Array> {
		yield this.bytes;
	}
}

/** The last file of the form, read from the network as it is used. */
export interface StreamedFile {
	readonly name: string;
	chunks(): AsyncGenerator<Uint8Array>;
	/** Reads and drops the rest of the request. */
	drain(): Promise<void>;
}

export interface MultipartForm {
	fields: [string, string][];
	files: Record<string, UploadedFile>;
	/** Set when the form announced its file as the last part. */
	upload?: StreamedFile;
}

export interface MultipartOptions {
	/** How many bytes of fields and files may be kept in memory. */
	limit: number;
	/** The field after which a file is handed over as `upload` instead of being kept. */
	streamField: string;
}

/** Collects chunks into one array, or null when they are over `limit` bytes; the rest is read and dropped either way. */
export async function collectBytes(chunks: AsyncIterable<Uint8Array>, limit: number): Promise<{ size: number; bytes: Uint8Array | null; }> {
	let kept: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of chunks) {
		size += chunk.length;
		if (size > limit) {
			kept = [];
		} else {
			kept.push(chunk);
		}
	}
	return { size, bytes: size > limit ? null : new Uint8Array(Buffer.concat(kept, size)) };
}

export async function *streamChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
	const reader = body.getReader();
	for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
		yield chunk.value;
	}
}

// request.formData() keeps a byte order mark, so this does too.
const decodeField = (bytes: Uint8Array): string => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);

class PartReader {
	private pending = Buffer.alloc(0);

	constructor(private readonly body: AsyncGenerator<Uint8Array>) {}

	private async receive(): Promise<void> {
		const { done, value } = await this.body.next();
		if (done) {
			throw new BrokenBodyError('The request ended before the end of the form.');
		}
		this.pending = Buffer.concat([this.pending, value]);
	}

	/** Whether `marker` comes next; it is not consumed. */
	async startsWith(marker: Buffer): Promise<boolean> {
		while (this.pending.length < marker.length) {
			await this.receive();
		}
		return this.pending.subarray(0, marker.length).equals(marker);
	}

	/** The data before `delimiter`, which is consumed too. */
	async *until(delimiter: Buffer): AsyncGenerator<Uint8Array> {
		for (;;) {
			const end = this.pending.indexOf(delimiter);
			if (end !== -1) {
				const data = this.pending.subarray(0, end);
				this.pending = this.pending.subarray(end + delimiter.length);
				yield data;
				return;
			}
			// The end of the data may be the start of the delimiter.
			const safe = Math.max(0, this.pending.length - delimiter.length + 1);
			if (safe > 0) {
				yield this.pending.subarray(0, safe);
			}
			this.pending = this.pending.subarray(safe);
			await this.receive();
		}
	}

	async drain(): Promise<void> {
		let next = await this.body.next();
		while (!next.done) {
			next = await this.body.next();
		}
	}

	async text(delimiter: Buffer, limit: number): Promise<string> {
		const { bytes } = await collectBytes(this.until(delimiter), limit);
		if (bytes === null) {
			throw new BodyTooLargeError('A form part has too long a header.');
		}
		return decodeField(bytes);
	}
}

// Browsers percent-encode exactly these characters in names.
const unescapeName = (value: string): string => value.replaceAll(/%(?:0A|0D|22)/gi, code => decodeURIComponent(code));

function dispositionValue(headers: string, name: string): string | null {
	const match = new RegExp(String.raw`^content-disposition:.*?[;\s]${name}="([^"]*)"`, 'im').exec(headers);
	return match === null ? null : unescapeName(match[1]);
}

/** The boundary of a multipart content type, or null for other types. */
export function multipartBoundary(contentType: string): string | null {
	const match = /^multipart\/form-data\b.*?;\s*boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
	return match === null ? null : match[1] ?? match[2];
}

/** Reads the form up to its end, or up to the file that follows `streamField`. */
export async function readMultipart(body: ReadableStream<Uint8Array>, boundary: string, { limit, streamField }: MultipartOptions): Promise<MultipartForm> {
	// Starting with a line break lets the first boundary match the same delimiter as the others.
	const reader = new PartReader((async function *() {
		yield Buffer.from('\r\n');
		yield* streamChunks(body);
	})());
	const delimiter = Buffer.from(`\r\n--${boundary}`);
	const lineEnd = Buffer.from('\r\n');
	const headerEnd = Buffer.from('\r\n\r\n');
	const formEnd = Buffer.from('--');
	const form: MultipartForm = { fields: [], files: {} };
	let left = limit;
	let streaming = false;
	await reader.text(delimiter, HEADER_LIMIT);
	// Clients may leave out the line break after the last boundary, so it is not waited for.
	while (!await reader.startsWith(formEnd)) {
		await reader.text(lineEnd, HEADER_LIMIT);
		const headers = await reader.text(headerEnd, HEADER_LIMIT);
		const name = dispositionValue(headers, 'name') ?? '';
		const fileName = dispositionValue(headers, 'filename');
		const content = reader.until(delimiter);
		if (fileName !== null && streaming) {
			form.upload = { name: fileName, chunks: () => content, drain: () => reader.drain() };
			return form;
		}
		const { size, bytes } = await collectBytes(content, left);
		if (bytes !== null) {
			left -= size;
		}
		if (fileName !== null) {
			form.files[name] = new UploadedFile(fileName, size, bytes ?? new Uint8Array());
			continue;
		}
		if (bytes === null) {
			throw new BodyTooLargeError('The form is too large.');
		}
		form.fields.push([name, decodeField(bytes)]);
		streaming ||= name === streamField;
	}
	return form;
}
