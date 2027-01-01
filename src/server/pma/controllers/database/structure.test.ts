// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { engineLookup } from './structure.ts';
import { renderTemplate } from '../../../twig/render.ts';

import type { DatabaseInterface } from '../../core/dbi.ts';

/** The cell in front of the default engine, rendered for a server with the given variables. */
async function engineCell(variables: [string, string][]): Promise<string | undefined> {
	const dbi = { fetchResult: async () => new Map(variables) } as unknown as Pick<DatabaseInterface, 'fetchResult'>;
	const html = await renderTemplate('database/structure/body_for_table_summary', { properties_num_columns: 1, dbi: await engineLookup(dbi) });
	expect(html).toContain('title="InnoDB is the default storage engine on this MySQL server."');
	return html.split('\n').find(line => line.includes('<th class="text-center">'));
}

describe('engineLookup', () => {
	it('lets the template fall back on servers without @@storage_engine, like MySQL 5.7 and MariaDB 12.3', async () => {
		// The line phpMyAdmin 5.2.3 prints for them.
		expect(await engineCell([['default_storage_engine', 'InnoDB']])).toBe(`${' '.repeat(68)}<th class="text-center">`);
	});

	it('answers the first question on servers that still have it', async () => {
		expect(await engineCell([['default_storage_engine', 'InnoDB'], ['storage_engine', 'InnoDB']])).toBe(`${' '.repeat(36)}<th class="text-center">`);
	});
});
