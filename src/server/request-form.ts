import {
	BodyTooLargeError,
	type MultipartForm,
	collectBytes,
	multipartBoundary,
	readMultipart,
	streamChunks,
} from '~/lib/multipart';
import { type RequestParams, paramsFrom } from '~/lib/pma-request';

/** How much of a form may be kept in memory, out of the 128 MB a Worker shares between all its requests. */
const FORM_LIMIT = 16_777_216;

/** The field that src/server/upload-script.ts adds before the file of the import form, which is then read while it uploads. */
export const FILE_LAST_FIELD = 'shoalbase_file_last';

async function readForm(request: Request): Promise<MultipartForm | null> {
	const contentType = request.headers.get('content-type') ?? '';
	if (request.method !== 'POST' || request.body === null) {
		return null;
	}
	const boundary = multipartBoundary(contentType);
	if (boundary !== null) {
		return readMultipart(request.body, boundary, { limit: FORM_LIMIT, streamField: FILE_LAST_FIELD });
	}
	if (!/^application\/x-www-form-urlencoded\b/i.test(contentType)) {
		return null;
	}
	const { bytes } = await collectBytes(streamChunks(request.body), FORM_LIMIT);
	if (bytes === null) {
		throw new BodyTooLargeError('The form is too large.');
	}
	return { fields: [...new URLSearchParams(new TextDecoder().decode(bytes))], files: {} };
}

/** Parses a form POST body once, since a body can only be read once and both the middleware and the dispatcher need it. */
export async function requestForm(request: Request, locals: App.Locals): Promise<MultipartForm | null> {
	locals.form ??= await readForm(request);
	return locals.form;
}

/** $_REQUEST before the token check: GET overlaid by POST, as PHP's default request_order "GP" builds it. */
export async function requestParams(request: Request, url: URL, locals: App.Locals): Promise<RequestParams> {
	const form = await requestForm(request, locals);
	return { ...paramsFrom(url.searchParams.entries()), ...paramsFrom(form?.fields ?? []) };
}
