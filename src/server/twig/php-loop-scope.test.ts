// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { createPmaEnvironment } from './environment';
import { phpScopedNodeExecutor } from './php-loop-scope';
import { createTemplateState } from './state';

async function render(templates: Record<string, string>, context: Record<string, unknown> = {}, strict = false): Promise<string> {
	const env = createPmaEnvironment({ templates, state: () => createTemplateState({}) });
	const template = await env.loadTemplate('t.twig');
	return template.render(env, context, { nodeExecutor: phpScopedNodeExecutor, strict });
}

describe('phpScopedNodeExecutor', () => {
	it('drops variables first set inside a for loop but keeps updates to existing ones, as tbl_chart.twig relies on', async () => {
		const source = '{% set seen = null %}{% for i in [1, 2] %}{% set seen = i %}{% set last = i %}{% endfor %}[{{ seen }}][{{ last }}]';
		expect(await render({ 't.twig': source })).toBe('[2][]');
	});

	it('applies to nested loops and included templates', async () => {
		const templates = {
			't.twig': '{% for a in [1] %}{% for b in [2] %}{% set inner = b %}{% endfor %}[{{ inner }}]{% endfor %}{{ include("i.twig") }}',
			'i.twig': '{% for c in [3] %}{% set leaked = c %}{% endfor %}[{{ leaked }}]',
		};
		expect(await render(templates)).toBe('[][]');
	});

	it('reads variables as Twing does: null and unknown ones print nothing, and the special names still work', async () => {
		const source = '{{ a }}|{{ none }}|{{ unknown }}|{{ none is defined ? 1 : 0 }}{{ unknown is defined ? 1 : 0 }}|{{ unknown|default("d") }}|{{ _self }}|{{ _charset }}|{{ _context.a }}';
		expect(await render({ 't.twig': source }, { a: 'x', none: null })).toBe('x|||10|d|t.twig|UTF-8|x');
	});

	it('still reports unknown variables in strict mode', async () => {
		await expect(render({ 't.twig': '{{ unknown }}' }, {}, true)).rejects.toThrow('Variable "unknown" does not exist');
	});
});
