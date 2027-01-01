import { describe, expect, it } from 'vitest';

import { currentUserHasPrivilege } from './menu.ts';

import type { DatabaseInterface } from '../core/dbi.ts';

/** An account with the privilege on one table, whose facts last from one request to the next. */
function account(grantedOn: string) {
	const facts = new Map<string, unknown>();
	const sent: string[] = [];
	const dbi = {
		getCurrentUserAndHost: async () => ['customer', '%'],
		fetchValue: async (sql: string) => {
			sent.push(sql);
			return sql.includes(grantedOn) ? 'TRIGGER' : false;
		},
		rememberAccount: async (key: string, compute: () => Promise<unknown>) => {
			if (!facts.has(key)) {
				facts.set(key, await compute());
			}
			return facts.get(key);
		},
	};
	return { dbi: dbi as unknown as DatabaseInterface, sent };
}

describe('currentUserHasPrivilege', () => {
	it('remembers what holds for the whole schema, but asks about each table', async () => {
		const { dbi, sent } = account('\'mine\'');
		expect(await currentUserHasPrivilege(dbi, 'TRIGGER', 'shop', 'other')).toBe(false);
		const first = sent.length;
		expect(await currentUserHasPrivilege(dbi, 'TRIGGER', 'shop', 'mine')).toBe(true);
		expect(sent.length - first).toBe(1);
	});

	it('does not take the answer about one schema for another', async () => {
		const { dbi } = account('\'shop\'');
		expect(await currentUserHasPrivilege(dbi, 'TRIGGER', 'blog')).toBe(false);
		expect(await currentUserHasPrivilege(dbi, 'TRIGGER', 'shop')).toBe(true);
	});
});
