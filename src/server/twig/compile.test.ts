// @vitest-environment node
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { compileTemplates } from './compile';
import * as coreFilters from './core-filters';
import { createTemplateParser } from './environment';
import * as helpers from './helpers';
import * as runtime from './runtime';
import { type TemplateStateInput, createTemplateState } from './state';

type Templates = Record<string, (context: Map<string, unknown>) => string>;

/** Compiles inline templates like scripts/precompile-templates.ts and renders the first one. */
async function renderAll(sources: Record<string, string>, context: Record<string, unknown> = {}, state: TemplateStateInput = {}): Promise<string> {
	const scope = { ...coreFilters, ...helpers, ...runtime };

	const load = new Function(...Object.keys(scope), `const templates = ${compileTemplates(sources, createTemplateParser())}; return templates;`) as (...values: unknown[]) => Templates;
	const [render] = Object.values(load(...Object.values(scope)));
	return helpers.withTemplateState(createTemplateState(state), () => render(runtime.toTemplateContext(context)));
}

const render = async (source: string, context?: Record<string, unknown>, state?: TemplateStateInput): Promise<string> => renderAll({ 't.twig': source }, context, state);

describe('PHP Twig semantics', () => {
	it('escapes single quotes like htmlspecialchars(ENT_QUOTES)', async () => {
		expect(await render('{{ v }}', { v: 'it\'s "x" <y> &' })).toBe('it&#039;s &quot;x&quot; &lt;y&gt; &amp;');
	});

	it('escapes for JavaScript and URLs like Twig PHP', async () => {
		expect(await render('{{ v|e(\'js\') }}|{{ v|e(\'url\') }}', { v: 'it\'s <a>' })).toBe(String.raw`it\u0027s\u0020\u003Ca\u003E|it%27s%20%3Ca%3E`);
	});

	it('casts booleans and null like PHP when concatenating', async () => {
		expect(await render('{{ t ~ \'|\' ~ f ~ \'|\' ~ n }}', { t: true, f: false, n: null })).toBe('1||');
	});

	it('treats null as an empty string in raw, case and format filters', async () => {
		expect(await render('[{{ n|raw }}{{ n|lower }}{{ n|upper }}{{ n|title }}{{ n|capitalize }}{{ \'%s!\'|format(n) }}]', { n: null })).toBe('[!]');
		expect(await render('{{ \'%s and %2$s\'|format(\'<b>\', 2)|raw }} {{ \'hello world\'|title }}')).toBe('<b> and 2 Hello World');
	});

	it('keeps PHP arrays as hashes so length, merge and keys work', async () => {
		expect(await render('{{ a|length }} {{ a|merge({z: 1})|keys|join(\',\') }}', { a: { k: 'v', j: 2 } })).toBe('2 k,j,z');
	});

	it('passes raw objects through untouched', async () => {
		expect(await render('{% set x = a|raw %}{{ x.k }}', { a: { k: 'v' } })).toBe('v');
	});
});

describe('scopes and inheritance', () => {
	it('drops variables first set inside a for loop but keeps updates to existing ones, as tbl_chart.twig relies on', async () => {
		const source = '{% set seen = null %}{% for i in [1, 2] %}{% set seen = i %}{% set last = i %}{% endfor %}[{{ seen }}][{{ last }}][{{ i }}]';
		expect(await render(source)).toBe('[2][][]');
		expect(await render(source, { i: 'outer', last: 'outer' })).toBe('[2][2][outer]');
	});

	it('scopes nested loops and included templates on their own', async () => {
		expect(await renderAll({
			't.twig': '{% for a in [1] %}{% for b in [2] %}{% set inner = b %}{% endfor %}[{{ inner }}]{% endfor %}{{ include("i.twig") }}[{{ leaked }}]',
			'i.twig': '{% set leaked = a %}[{{ outer }}]',
		}, { outer: 'o' })).toBe('[][o][]');
	});

	it('passes only the given variables to an include with "only"', async () => {
		const sources = { 't.twig': '{% include "i.twig" with {x: 1} only %}{% include "i.twig" with {x: 2} %}', 'i.twig': '[{{ x }}{{ y }}]' };
		expect(await renderAll(sources, { y: 'y' })).toBe('[1][2y]');
	});

	it('counts loops, also through loop.parent and an include that receives every variable', async () => {
		expect(await render('{% for a in [1, 2] %}{% for b in [1, 2] %}{{ loop.parent.loop.index0 }}{{ loop.index }}{{ loop.revindex }}{{ loop.last ? "." : "," }}{% endfor %}{% endfor %}')).toBe('012,021.112,121.');
		expect(await renderAll({ 't.twig': '{% for a in [1, 2] %}{% include "i.twig" %}{% endfor %}', 'i.twig': '{{ loop.index }}/{{ loop.length }};' })).toBe('1/2;2/2;');
	});

	it('runs the else branch of a loop without items only', async () => {
		const source = '{% for key, item in items %}{{ key }}={{ item }};{% else %}none{% endfor %}';
		expect(await render(source, { items: {} })).toBe('none');
		expect(await render(source, { items: { a: 1, b: 2 } })).toBe('a=1;b=2;');
	});

	it('replaces the blocks of the extended template and keeps their variables inside', async () => {
		expect(await renderAll({
			'child.twig': '{% extends "base.twig" %}{% block title %}{% set x = 2 %}{{ x }}<{{ html }}{% endblock %}',
			'base.twig': '{% block title %}base{% endblock %}|{{ x }}|{% block body %}default{% endblock %}',
		}, { x: 1, html: '<' })).toBe('2<&lt;|1|default');
	});
});

describe('values', () => {
	it('prints captured blocks as they are, but escapes them when asked to', async () => {
		expect(await render('{% set b %}<b>{{ v }}</b>{% endset %}{{ b }} {{ b|e }}', { v: '&' })).toBe('<b>&amp;</b> &lt;b&gt;&amp;amp;&lt;/b&gt;');
	});

	it('prints nothing for null and unknown variables, of which only the null one is defined', async () => {
		expect(await render('{{ none }}|{{ unknown }}|{{ none is defined ? 1 : 0 }}{{ unknown is defined ? 1 : 0 }}|{{ unknown|default("d") }}|{{ unknown.x["y"] }}', { none: null })).toBe('||10|d|');
	});

	it('takes "0" and empty arrays for false in an if, like PHP', async () => {
		for (const value of ['0', '', [], {}, null, 0, false]) {
			expect(await render('{% if v %}yes{% else %}no{% endif %}', { v: value })).toBe('no');
		}
		expect(await render('{% if v %}yes{% endif %}', { v: 'false' })).toBe('yes');
	});

	it('compares loosely like PHP', async () => {
		expect(await render('{{ "1" == 1 }}|{{ null == "" }}|{{ 0 == null }}|{{ "a" == "b" }}|{{ 2 in ["1", "2"] }}|{{ "b" in "abc" }}', {})).toBe('1|1|1||1|1');
	});

	it('finds properties and the methods of objects, with or without "get" and "is"', async () => {
		class Column {
			readonly comment = 'c';

			getName(): string {
				return 'n';
			}

			isNull(): boolean {
				return true;
			}

			repeat(text: string, times: number): string {
				return text.repeat(times);
			}
		}
		expect(await render('{{ o.comment }}{{ o.name }}{{ o.getName() }}{{ o.null }}{{ o.repeat("x", 2) }}{{ o.missing }}{{ o.name is defined ? 1 }}{{ o.missing is defined ? 1 }}', { o: new Column() })).toBe('cnn1xx1');
	});

	it('refuses methods that return promises, because a render cannot wait', async () => {
		await expect(render('{{ dbi.fetchValue("SELECT 1") }}', { dbi: { fetchValue: async () => 1 } })).rejects.toThrow('fetchValue() must not return a promise');
	});

	it('understands POSIX classes in patterns', async () => {
		expect(await render('{{ v matches \'@^SELECT[[:space:]]+@i\' ? 1 : 0 }}', { v: 'select 1' })).toBe('1');
		expect(await render('{{ v matches \'@^SELECT[[:space:]]+@i\' ? 1 : 0 }}', { v: 'selection' })).toBe('0');
	});

	it('encodes JSON with lists for arrays and PHP\'s flags', async () => {
		expect(await render('{{ v|json_encode|raw }} {{ v|json_encode(64)|raw }}', { v: { a: [1, '/'], b: { c: null } } })).toBe('{"a":[1,"/"],"b":{"c":null}} {"a":[1,"/"],"b":{"c":null}}');
	});
});

describe('constructs no template uses', () => {
	it('fails the build instead of guessing', async () => {
		await expect(render('{{ _context.a }}')).rejects.toThrow('"_context" is not supported');
		await expect(render('{% include name %}')).rejects.toThrow('constant');
		await expect(render('{{ url() }}')).rejects.toThrow('"route"');
		await expect(render('{{ url("/", {}, true, 4) }}')).rejects.toThrow('Unknown arguments');
	});
});

describe('{% trans %}', () => {
	it('translates the inline form without escaping, like TransNode', async () => {
		expect(await render('{% trans \'Log in\' %}|{% trans \'<b>\' %}')).toBe('Log in|<b>');
	});

	it('escapes the |trans filter output because it is not marked safe', async () => {
		expect(await render('{{ \'a<b\'|trans }}')).toBe('a&lt;b');
	});

	it('trims the block body and substitutes variables unescaped', async () => {
		expect(await render('{% trans %}\n  Hello {{ name }}!\n{% endtrans %}', { name: '<Bob>' })).toBe('Hello <Bob>!');
	});

	it('selects plural forms and binds %count% to the plural expression', async () => {
		const source = '{% trans %}{{ count }} table{% plural n %}{{ count }} tables{% endtrans %}';
		expect(await render(source, { n: 1 })).toBe('1 table');
		expect(await render(source, { n: -3 })).toBe('3 tables');
	});

	it('accepts context and notes sections', async () => {
		expect(await render('{% trans %}View all{% context %}View all themes{% endtrans %}')).toBe('View all');
		expect(await render('{% trans %}Rows{% notes %}Shown in the table header{% endtrans %}')).toBe('Rows');
		expect(await render('{% trans %}{{ n }} row{% plural n %}{{ n }} rows{% context %}Rows{% endtrans %}', { n: 2 })).toBe('2 rows');
	});

	it('looks messages and contexts up in the configured catalog', async () => {
		const catalog = {
			gettext: (message: string, context: string | null) => `[${context ?? '-'}] ${message}`,
			ngettext: (singular: string) => `[n] ${singular}`,
		};
		expect(await render('{% trans %}View all{% context %}View all themes{% endtrans %}', {}, { catalog })).toBe('[View all themes] View all');
		expect(await render('{{ \'Go\'|trans }}', {}, { catalog })).toBe('[-] Go');
	});

	it('rejects expressions other than simple variables and translation domains', async () => {
		await expect(render('{% trans %}Hi {{ user.name }}{% endtrans %}')).rejects.toThrow('simple variables');
		await expect(render('{% trans from \'x\' %}Hi{% endtrans %}')).rejects.toThrow('domains');
	});
});

describe('phpMyAdmin helpers', () => {
	it('renders hidden inputs and URLs with the request token and server', async () => {
		const state = { url: { token: 'abc', server: 2, hasLangCookie: false } };
		expect(await render('{{ get_hidden_inputs({db: \'x\'}) }}', {}, state)).toBe(
			'<input type="hidden" name="db" value="x"><input type="hidden" name="server" value="2"><input type="hidden" name="lang" value="en"><input type="hidden" name="token" value="abc">',
		);
		expect(await render('{{ url(\'/sql\', {db: \'a b\'}) }}', {}, state)).toBe('index.php?route=/sql&db=a+b&server=2&lang=en');
	});

	it('treats is_safe helpers as safe for HTML only, like Twig PHP\'s compile-time analysis', async () => {
		const image = '<img src="themes/dot.gif" title="" alt="" class="icon ic_b_help">';
		expect(await render('{{ get_image(\'b_help\') }}')).toBe(image);
		expect(await render('{{ x ? get_image(\'b_help\') : \'<i>\' ~ y }}', { x: false, y: '<b>' })).toBe('&lt;i&gt;&lt;b&gt;');
		expect(await render('{{ x ? get_image(\'b_help\') : \'<i>\' ~ y }}', { x: true, y: '' })).toBe(image);
		// A safe result stored in a variable is plain text again, so printing it escapes it.
		expect(await render('{% set i = get_image(\'b_help\') %}{{ i }}')).toBe('&lt;img src=&quot;themes/dot.gif&quot; title=&quot;&quot; alt=&quot;&quot; class=&quot;icon ic_b_help&quot;&gt;');
		// In a js context the same helper is JS-escaped, as in the mysqlDocTemplate line of the live login page.
		const login = readFileSync(new URL('../../../tests/fixtures/pma-5.2.3/login.page.html', import.meta.url), 'utf8');
		const liveTemplate = /var mysqlDocTemplate = '([^']*)';/.exec(login)?.[1];
		expect(await render('{% autoescape \'js\' %}{{ get_mysql_docu_url(\'%s\') }}|{% trans "it\'s" %}{% endautoescape %}', {}, { mysqlVersion: 55000 }))
			.toBe(`${liveTemplate}|it's`);
	});

	it('fails loudly when a database-backed helper has no request-bound implementation', async () => {
		const source = '{{ get_tracker_version(\'db\', \'t\') }}';
		await expect(render(source)).rejects.toThrow('get_tracker_version is not implemented yet');
		expect(await render(source, {}, { functionOverrides: { get_tracker_version: () => 3 } })).toBe('3');
	});
});
