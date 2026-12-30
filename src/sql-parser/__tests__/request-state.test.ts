import { describe, expect, it } from 'vitest';

import { Context, withParserState } from '../index.ts';

describe('withParserState', () => {
	it('keeps the server version and SQL mode of requests that run at the same time apart', async () => {
		const request = (version: string, mode: string) => withParserState(async () => {
			Context.loadClosest(version);
			Context.setMode(mode);
			// Another request gets its turn here, as it does while this one waits for a query.
			await Promise.resolve();
			return { knowsPersist: Context.isKeyword('PERSIST') !== null, quoted: Context.escape('a') };
		});

		await expect(Promise.all([request('MySql50700', 'ANSI_QUOTES'), request('MySql80400', '')])).resolves.toEqual([
			{ knowsPersist: false, quoted: '"a"' },
			{ knowsPersist: true, quoted: '`a`' },
		]);
		expect(Context.getMode()).toBe(0);
	});
});
