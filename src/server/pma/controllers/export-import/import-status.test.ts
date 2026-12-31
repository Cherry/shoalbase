// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { controllers } from './import-status.ts';

import type { Controller } from '../../dispatcher.ts';

/** An upload id as uniqid() makes it, for a form shown `minutes` ago. */
const uploadId = (minutes: number): string => `${Math.floor((Date.now() / 1000) - (minutes * 60)).toString(16).padStart(8, '0')}00000`;

/** Polls the status of an upload and returns whether it is finished; the session data may change. */
async function pollFinished(id: string, data: Record<string, unknown>): Promise<boolean> {
	let body = '';
	const context = {
		request: { query: { id } },
		session: { data },
		response: {
			disable: () => {},
			header: () => {},
			addHTML: (html: string) => {
				body += html;
			},
			response: async () => new Response(body),
		},
	};
	const response = await controllers['Import/StatusController'](context as unknown as Parameters<Controller>[0]);
	const { finished } = await response.json() as { finished: boolean; };
	return finished;
}

const messageOf = (id: string) => {
	return { message: 'Import has been successfully finished', go_back_url: null, upload_id: id };
};

describe('/import-status', () => {
	it('keeps waiting for an upload that takes longer than ten minutes', async () => {
		expect(await pollFinished(uploadId(15), {})).toBe(false);
	});

	it('does not show the message of an earlier import when it stops waiting', async () => {
		const data: Record<string, unknown> = { Import_message: messageOf(uploadId(60)) };
		expect(await pollFinished(uploadId(45), data)).toBe(true);
		expect(data.Import_message).toBeUndefined();
	});

	it('keeps the message of the upload it reports as finished', async () => {
		const id = uploadId(1);
		const message = messageOf(id);
		const data: Record<string, unknown> = { Import_message: message, __upload_status: { [id]: { id, finished: true } } };
		expect(await pollFinished(id, data)).toBe(true);
		expect(data.Import_message).toEqual(message);
	});
});
