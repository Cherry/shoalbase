// Pure parts of Controllers\Table\FindReplaceController: the SQL it runs and its preg_replace() of regex matches.
import { backquote } from '../../twig/sanitize.ts';
import { escapeMysqlLikeString, escapeString } from '../dbi-sql.ts';

// An escape, a bracketed class, a quantifier, or a character PCRE reads differently from JavaScript's strict Unicode mode.
const PATTERN_TOKENS = /\\[\s\S]|\[(?:\\[\s\S]|[^\\\]])*\]|\{\d+(?:,\d*)?\}|[.{}\]]/g;

// Strict Unicode mode rejects needless escapes such as \- and \", which PCRE reads as the character itself.
const escapeLiterals = (token: string): string => token.replaceAll(/\\([^\dA-Z])/giu, (_, character: string) => String.raw`\u{${(character.codePointAt(0) as number).toString(16)}}`);

/**
 * Compiles a PCRE pattern, or returns null when JavaScript has no equivalent. The strict Unicode mode matters:
 * without it, syntax JavaScript lacks (\A, \h, possessive quantifiers) compiles into a pattern that matches something else.
 */
function compilePattern(pattern: string): RegExp | null {
	// POSIX classes and a leading ] in a class compile in JavaScript too, but mean something else.
	if (/\[:|\[\^?\]/.test(pattern)) {
		return null;
	}
	const inlineFlags = /^\(\?([ims]+)\)/.exec(pattern);
	const flags = [...new Set(inlineFlags?.[1])].join('');
	// PCRE's dot stops at a line feed only, while JavaScript's also stops at a carriage return.
	const dot = flags.includes('s') ? '[^]' : String.raw`[^\n]`;
	const source = pattern.slice(inlineFlags?.[0].length ?? 0).replaceAll(PATTERN_TOKENS, (token) => {
		if (token === '.') {
			return dot;
		}
		if (token.length === 1) {
			return `\\${token}`;
		}
		return escapeLiterals(token);
	});
	try {
		return new RegExp(source, `gu${flags}`);
	} catch {
		return null;
	}
}

/** Splits a preg_replace() replacement into literal text and group references (\1, $1, ${1}). */
function replacementParts(replacement: string): (string | number)[] {
	const parts: (string | number)[] = [];
	let literal = '';
	const pattern = /\\(\d{1,2})|\$(\d{1,2})|\$\{(\d{1,2})\}|\\\\|[\s\S]/g;
	for (const match of replacement.matchAll(pattern)) {
		const group = match[1] ?? match[2] ?? match[3];
		if (group === undefined) {
			literal += match[0] === '\\\\' ? '\\' : match[0];
			continue;
		}
		parts.push(literal, Number(group));
		literal = '';
	}
	parts.push(literal);
	return parts;
}

/** preg_replace() on each subject; null when the pattern cannot be compiled, so callers never mistake that for an empty result. */
export function pregReplaceAll(pattern: string, replacement: string, subjects: string[]): string[] | null {
	const regex = compilePattern(pattern);
	if (regex === null) {
		return null;
	}
	const parts = replacementParts(replacement);
	return subjects.map(subject => subject.replace(regex, (...args: unknown[]) => {
		// The replacer gets the match and its captures, then the offset, the subject and, with named groups, a groups object.
		const hasNamedGroups = typeof args.at(-1) === 'object' && args.at(-1) !== undefined;
		const captures = args.slice(0, hasNamedGroups ? -3 : -2) as (string | undefined)[];
		return parts.map(part => (typeof part === 'number' ? captures[part] ?? '' : part)).join('');
	}));
}

/** The column's text as bytes, so values that differ only in case, accents or trailing spaces stay apart whatever its collation. */
const bytesOf = (name: string, charSet: string): string => `CAST(CONVERT(${name} USING ${charSet}) AS BINARY)`;

/** The preview query of a plain (non-regex) find. Upstream inserts both strings unescaped, so a quote or backslash breaks its query. */
export function previewQuery(column: string, db: string, table: string, find: string, replaceWith: string, charSet: string): string {
	const name = backquote(column);
	return `SELECT ${name}, REPLACE(${name}, '${escapeString(find)}', '${escapeString(replaceWith)}'), COUNT(*) FROM ${backquote(db)}.${backquote(table)} WHERE ${name} LIKE '%${escapeMysqlLikeString(find)}%' COLLATE ${charSet}_bin GROUP BY ${name} ORDER BY ${name} ASC`;
}

/** The query listing the distinct values a regex find matches. */
export function regexRowsQuery(column: string, db: string, table: string, find: string, charSet: string): string {
	const name = backquote(column);
	return `SELECT MIN(${name}), 1, COUNT(*) FROM ${backquote(db)}.${backquote(table)} WHERE ${name} RLIKE '${escapeString(find)}' COLLATE ${charSet}_bin GROUP BY ${bytesOf(name, charSet)} ORDER BY 1 ASC`;
}

export interface ReplaceInput {
	column: string;
	table: string;
	find: string;
	replaceWith: string;
	charSet: string;
}

/** FindReplaceController::replace()'s UPDATE for a plain find. */
export function replaceQuery({ column, table, find, replaceWith, charSet }: ReplaceInput): string {
	const name = backquote(column);
	return `UPDATE ${backquote(table)} SET ${name} = REPLACE(${name}, '${escapeString(find)}', '${escapeString(replaceWith)}') WHERE ${name} LIKE '%${escapeMysqlLikeString(find)}%' COLLATE ${charSet}_bin`;
}

/** FindReplaceController::replace()'s UPDATE for a regex find, from [original, replaced] pairs. */
export function regexReplaceQuery({ column, table, find, charSet }: ReplaceInput, replacements: [string, string][]): string {
	const name = backquote(column);
	let value = name;
	if (replacements.length > 0) {
		const cases = replacements.map(([original, replaced]) => `\n WHEN ${bytesOf(name, charSet)} = '${escapeString(original)}' THEN '${escapeString(replaced)}'`);
		// Rows added since the values were read match no case, and without ELSE they would become NULL.
		value = `CASE${cases.join('')} ELSE ${name} END`;
	}
	return `UPDATE ${backquote(table)} SET ${name} = ${value} WHERE ${name} RLIKE '${escapeString(find)}' COLLATE ${charSet}_bin`;
}
