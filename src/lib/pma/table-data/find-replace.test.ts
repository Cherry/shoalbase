import { describe, expect, it } from 'vitest';

import {
	pregReplaceAll,
	previewQuery,
	regexReplaceQuery,
	regexRowsQuery,
	replaceQuery,
} from './find-replace.ts';

const replaceOne = (pattern: string, replacement: string, subject: string) => pregReplaceAll(pattern, replacement, [subject])?.[0];

describe('pregReplaceAll', () => {
	// eslint-disable-next-line no-template-curly-in-string -- ${N} is PHP's preg_replace() reference syntax.
	it('replaces every match and expands \\N, $N and ${N} references', () => {
		// eslint-disable-next-line no-template-curly-in-string -- see above.
		expect(replaceOne('([a-z])a', '<$1\\1${1}>', 'Grace ada')).toBe('G<rrr>ce a<ddd>');
		expect(replaceOne('x', '\\\\', 'x')).toBe('\\');
		expect(replaceOne('(a)|(b)', '[$2]', 'ab')).toBe('[][b]');
		expect(replaceOne('(?<first>a)', '$1!', 'a')).toBe('a!');
		expect(pregReplaceAll('a', 'b', ['a', 'xa'])).toEqual(['b', 'xb']);
	});

	it('reads PCRE syntax that JavaScript spells differently', () => {
		expect(replaceOne('(?i)foo', 'bar', 'Foo fighters')).toBe('bar fighters');
		expect(replaceOne('(?s)a.b', 'x', 'a\nb')).toBe('x');
		expect(replaceOne('a.b', 'x', 'a\nb a\rb')).toBe('a\nb x');
		expect(replaceOne(String.raw`\d+\-\"[\-.]`, 'x', '12-".')).toBe('x');
		expect(replaceOne('{a}]', 'x', '{a}]')).toBe('x');
		expect(replaceOne('a{2,}', 'x', 'baaa')).toBe('bx');
		expect(replaceOne('^.$', 'x', '😀')).toBe('x');
	});

	it.each(['(', String.raw`\Afoo`, String.raw`a\h`, '[[:alpha:]]', '[]a]', 'a++', 'a(?i)b'])('refuses %s instead of matching something else', (pattern) => {
		expect(pregReplaceAll(pattern, 'x', ['Afoo'])).toBeNull();
	});
});

describe('find and replace SQL', () => {
	const input = { column: 'n', table: 't', find: 'a', replaceWith: 'b', charSet: 'utf8mb4' };

	it('escapes what a plain find looks for', () => {
		expect(previewQuery('name', 'db', 't', 'a\'', '5%', 'utf8mb4')).toBe(String.raw`SELECT ${'`name`'}, REPLACE(${'`name`'}, 'a\'', '5%'), COUNT(*) FROM ${'`db`.`t`'} WHERE ${'`name`'} LIKE '%a\'%' COLLATE utf8mb4_bin GROUP BY ${'`name`'} ORDER BY ${'`name`'} ASC`);
		expect(replaceQuery({ ...input, find: '%\'', replaceWith: '\\' })).toBe(String.raw`UPDATE ${'`t`'} SET ${'`n`'} = REPLACE(${'`n`'}, '%\'', '\\') WHERE ${'`n`'} LIKE '%\\%\'%' COLLATE utf8mb4_bin`);
	});

	it('keeps values apart that the column collation treats as equal', () => {
		expect(regexRowsQuery('n', 'db', 't', 'a\'', 'utf8mb4')).toBe('SELECT MIN(`n`), 1, COUNT(*) FROM `db`.`t` WHERE `n` RLIKE \'a\\\'\' COLLATE utf8mb4_bin GROUP BY CAST(CONVERT(`n` USING utf8mb4) AS BINARY) ORDER BY 1 ASC');
		expect(regexReplaceQuery(input, [['xa', 'xb']])).toBe('UPDATE `t` SET `n` = CASE\n WHEN CAST(CONVERT(`n` USING utf8mb4) AS BINARY) = \'xa\' THEN \'xb\' ELSE `n` END WHERE `n` RLIKE \'a\' COLLATE utf8mb4_bin');
	});

	it('changes nothing when no value matched', () => {
		expect(regexReplaceQuery(input, [])).toBe('UPDATE `t` SET `n` = `n` WHERE `n` RLIKE \'a\' COLLATE utf8mb4_bin');
	});
});
