// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
	BodyTooLargeError,
	BrokenBodyError,
	type MultipartForm,
	collectBytes,
	multipartBoundary,
	readMultipart,
} from './multipart.ts';

const options = { limit: 1000, streamField: 'last' };

/** A body that arrives in pieces of `size` bytes. */
function bodyOf(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			for (let offset = 0; offset < bytes.length; offset += size) {
				controller.enqueue(bytes.subarray(offset, offset + size));
			}
			controller.close();
		},
	});
}

async function encode(form: FormData): Promise<{ bytes: Uint8Array; boundary: string; }> {
	const response = new Response(form);
	const boundary = multipartBoundary(response.headers.get('content-type') as string) as string;
	return { bytes: new Uint8Array(await response.arrayBuffer()), boundary };
}

async function read(form: FormData, size: number): Promise<MultipartForm> {
	const { bytes, boundary } = await encode(form);
	return readMultipart(bodyOf(bytes, size), boundary, options);
}

const text = (bytes: Uint8Array | null): string => new TextDecoder().decode(bytes as Uint8Array);

function importForm(content: string): FormData {
	const form = new FormData();
	form.append('db', 'test');
	form.append('last', '1');
	form.append('import_file', new File([content], 'dump.sql'));
	return form;
}

describe('multipartBoundary', () => {
	it('reads plain and quoted boundaries, and ignores other types', () => {
		expect(multipartBoundary('multipart/form-data; boundary=----abc')).toBe('----abc');
		expect(multipartBoundary('Multipart/Form-Data; charset=utf-8; boundary="a b"')).toBe('a b');
		expect(multipartBoundary('application/x-www-form-urlencoded')).toBeNull();
	});
});

describe('readMultipart', () => {
	it.each([1, 7, 100000])('reads what a browser sends in pieces of %i bytes', async (size) => {
		const form = new FormData();
		form.append('name[]', 'a\r\nb');
		form.append('name[]', 'é \u{1F600}');
		form.append('empty', '');
		form.append('"quoted"', 'x');
		form.append('file', new File(['\r\n--not the boundary\r\n'], 'dump "1".sql'));
		const result = await read(form, size);
		expect(result.fields).toEqual([['name[]', 'a\r\nb'], ['name[]', 'é \u{1F600}'], ['empty', ''], ['"quoted"', 'x']]);
		expect(result.files.file.name).toBe('dump "1".sql');
		expect(text(result.files.file.bytes)).toBe('\r\n--not the boundary\r\n');
		expect(result.upload).toBeUndefined();
	});

	it('hands over the file after the marker without keeping it, whatever its size', async () => {
		const content = 'SELECT 1;\r\n'.repeat(1000);
		const result = await read(importForm(content), 64);
		expect(result.fields).toEqual([['db', 'test'], ['last', '1']]);
		expect(result.upload?.name).toBe('dump.sql');
		const { bytes } = await collectBytes(result.upload?.chunks() as AsyncGenerator<Uint8Array>, 100000);
		expect(text(bytes)).toBe(content);
	});

	it('reads the rest of the request when the file is not wanted', async () => {
		const { bytes, boundary } = await encode(importForm('x'.repeat(5000)));
		let sent = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(bytes.subarray(sent, sent + 100));
				sent += 100;
				if (sent >= bytes.length) {
					controller.close();
				}
			},
		});
		const result = await readMultipart(body, boundary, options);
		expect(sent).toBeLessThan(bytes.length);
		await result.upload?.drain();
		expect(sent).toBeGreaterThanOrEqual(bytes.length);
	});

	it('keeps the size but not the content of a file over the limit, and still reads what follows', async () => {
		const form = new FormData();
		form.append('file', new File(['x'.repeat(1001)], 'big.sql'));
		form.append('after', 'y');
		const { files, fields } = await read(form, 50);
		expect([files.file.size, files.file.bytes.length]).toEqual([1001, 0]);
		expect(files.file.isTruncated).toBe(true);
		expect(fields).toEqual([['after', 'y']]);
	});

	it('refuses fields over the limit in total', async () => {
		const form = new FormData();
		form.append('a', 'x'.repeat(600));
		form.append('b', 'x'.repeat(600));
		await expect(read(form, 50)).rejects.toThrow(BodyTooLargeError);
	});

	it('reports a body that ends early, in a field and in the streamed file', async () => {
		const { bytes, boundary } = await encode(importForm('x'.repeat(500)));
		await expect(readMultipart(bodyOf(bytes.subarray(0, 60), 50), boundary, options)).rejects.toThrow(BrokenBodyError);
		const cut = await readMultipart(bodyOf(bytes.subarray(0, -40), 50), boundary, options);
		await expect(collectBytes(cut.upload?.chunks() as AsyncGenerator<Uint8Array>, 1000)).rejects.toThrow(BrokenBodyError);
	});

	it.each(['--b--', '--b--\r\n', '--b--\r\nepilogue'])('accepts a form that ends with %j', async (end) => {
		const body = new TextEncoder().encode(`--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n${end}`);
		for (const size of [1, 4096]) {
			const { fields } = await readMultipart(bodyOf(body, size), 'b', options);
			expect(fields).toEqual([['a', '1']]);
		}
		await expect(readMultipart(bodyOf(body.subarray(0, body.indexOf(0x31) + 6), 4096), 'b', options)).rejects.toThrow(BrokenBodyError);
	});

	it('refuses a part with an endless header and reads a part without a name', async () => {
		const part = (headers: string): Uint8Array => new TextEncoder().encode(`--b\r\n${headers}\r\n\r\nvalue\r\n--b--\r\n`);
		await expect(readMultipart(bodyOf(part(`X: ${'x'.repeat(20000)}`), 4096), 'b', options)).rejects.toThrow(BodyTooLargeError);
		const { fields } = await readMultipart(bodyOf(part('X: y'), 4096), 'b', options);
		expect(fields).toEqual([['', 'value']]);
	});
});

describe('UploadedFile', () => {
	it('gives its content as one chunk', async () => {
		const form = new FormData();
		form.append('file', new File(['abc'], 'a.txt'));
		const { files } = await read(form, 100);
		const { bytes } = await collectBytes(files.file.chunks(), 10);
		expect(text(bytes)).toBe('abc');
	});
});
