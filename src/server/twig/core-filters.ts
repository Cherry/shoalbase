// Twig's own filters and functions, as far as phpMyAdmin's templates use them. Arguments arrive in Twig's parameter order with defaults filled in.
import {
	Markup,
	entriesOf,
	escapeValue,
	helperArgument,
	isEmpty,
	isTraversable,
	mergeMaps,
	printValue,
	rawValue,
	toMap,
} from './runtime.ts';
import { phpJsonEncode, phpJsonNumbers } from '../../lib/pma/json.ts';
import { sprintf } from '../../lib/pma/sprintf.ts';
import { numberFormat } from '../../lib/pma/util.ts';
import { strtr } from '../../lib/twig/i18n.ts';
import { httpBuildQuery, phpString, phpTrim } from '../../lib/twig/php.ts';

export type CoreHelper = (...args: never[]) => unknown;

const JSON_UNESCAPED_SLASHES = 64;
const JSON_PRETTY_PRINT = 128;

const valuesOf = (value: unknown): unknown[] => [...entriesOf(value)].map(([, item]) => item);

function slice(value: unknown, start: number, length: number | null, preserveKeys: boolean): unknown {
	if (!isTraversable(value)) {
		const text = printValue(value);
		return text.slice(start).slice(0, length ?? undefined);
	}
	const entries = [...entriesOf(value)].slice(start).slice(0, length ?? undefined);
	let index = 0;
	return new Map(entries.map(([key, item]) => [typeof key === 'number' && !preserveKeys ? index++ : key, item]));
}

function join(value: unknown, glue: string): string {
	return valuesOf(value).map(item => printValue(item)).join(glue);
}

function length(value: unknown): number {
	if (value === null || value === undefined) {
		return 0;
	}
	if (value instanceof Map) {
		return value.size;
	}
	if (typeof value === 'string' || Array.isArray(value)) {
		return value.length;
	}
	return String(value).length;
}

/** PHP arrays with the keys 0, 1, 2, ... encode as lists and all others as objects. */
function toJsonValue(value: unknown): unknown {
	if (!isTraversable(value)) {
		return value;
	}
	const entries = [...entriesOf(value)];
	if (entries.every(([key], index) => Number(key) === index)) {
		return entries.map(([, item]) => toJsonValue(item));
	}
	return Object.fromEntries(entries.map(([key, item]) => [String(key), toJsonValue(item)]));
}

function jsonEncode(value: unknown, options: number): string {
	const plain = toJsonValue(value);
	if (options === 0) {
		return phpJsonNumbers(JSON.stringify(plain));
	}
	const encoded = phpJsonEncode(plain, (options & JSON_PRETTY_PRINT) !== 0);
	return (options & JSON_UNESCAPED_SLASHES) === 0 ? encoded : encoded.replaceAll(String.raw`\/`, '/');
}

/** date('U'), the only format the templates ask for, of a DATETIME string or a timestamp. */
function timestamp(value: unknown, format: string | null): string {
	if (format !== 'U') {
		throw new Error(`The date format "${format}" is not supported.`);
	}
	if (typeof value === 'number') {
		return String(Math.trunc(value));
	}
	const time = value === null ? Date.now() : new Date(phpString(value).replace(' ', 'T')).getTime();
	return String(Math.floor(time / 1000));
}

/** PHP's strip_tags(): repeats until nothing is left to remove, so that removing one tag cannot form another. */
function stripTags(value: unknown): string {
	let text = phpString(value);
	for (;;) {
		const stripped = text.replaceAll(/<!--[\s\S]*?-->|<\?(?:php)?[\s\S]*?\?>/gi, '').replaceAll(/<\/?[\da-z]*\b[^>]*>?/gi, '');
		if (stripped === text) {
			return stripped;
		}
		text = stripped;
	}
}

function urlEncode(value: unknown): string {
	if (isTraversable(value)) {
		return httpBuildQuery(helperArgument(value) as Record<string, unknown>).replaceAll('+', '%20');
	}
	return encodeURIComponent(phpString(value));
}

function escape(value: unknown, strategy: string | null): unknown {
	// An explicit |e('js') escapes captured blocks too, which autoescaping would leave alone.
	const escaped = escapeValue(value instanceof Markup ? value.content : value, strategy ?? 'html');
	return typeof escaped === 'string' ? new Markup(escaped) : escaped;
}

function sort(value: unknown, compare: (left: unknown, right: unknown) => number): Map<unknown, unknown> {
	return new Map([...entriesOf(value)].toSorted(([, left], [, right]) => compare(left, right)));
}

/** The filters by name. */
export const coreFilters: Record<string, CoreHelper> = {
	capitalize: (value: unknown) => {
		const [first = '', ...rest] = phpString(value);
		return first.toUpperCase() + rest.join('').toLowerCase();
	},
	date: timestamp,
	default: (value: unknown, fallback: unknown) => (isEmpty(value) ? fallback : value),
	e: escape,
	escape,
	first: (value: unknown) => {
		const first = slice(value, 0, 1, false);
		return first instanceof Map ? first.values().next().value : first;
	},
	format: (format: unknown, ...args: unknown[]) => sprintf(phpString(format), ...args.map(arg => phpString(arg))),
	join,
	json_encode: (value: unknown, options: unknown) => jsonEncode(value, Number(options ?? 0)),
	keys: (value: unknown) => toMap(value).keys().toArray(),
	length,
	lower: (value: unknown) => phpString(value).toLowerCase(),
	merge: (first: unknown, second: unknown) => mergeMaps(toMap(first), toMap(second)),
	number_format: (value: unknown, decimals: number | null, point: string | null, separator: string | null) => numberFormat(Number(value), decimals ?? 0, point ?? '.', separator ?? ','),
	raw: rawValue,
	replace: (value: unknown, pairs: unknown) => strtr(phpString(value), new Map([...entriesOf(pairs)].map(([from, to]) => [String(from), phpString(to)]))),
	reverse: (value: unknown, preserveKeys: boolean) => slice(new Map([...entriesOf(value)].toReversed()), 0, null, preserveKeys),
	slice,
	sort,
	split: (value: unknown, delimiter: string) => phpString(value).split(delimiter),
	striptags: stripTags,
	title: (value: unknown) => phpString(value).toLowerCase().replaceAll(/^.|\s+./g, start => start.toUpperCase()),
	trim: (value: unknown) => phpTrim(phpString(value)),
	upper: (value: unknown) => phpString(value).toUpperCase(),
	url_encode: urlEncode,
};

/** `low..high`, which counts down when low is the larger one, like PHP's range(). */
export function range(low: unknown, high: unknown, step = 1): Map<number, number> {
	const start = Number(low);
	const end = Number(high);
	const direction = start > end ? -1 : 1;
	const count = Math.floor(Math.abs(end - start) / step) + 1;
	return new Map(Array.from({ length: count }, (_, index) => [index, start + direction * step * index]));
}

/** The functions by name; include() is compiled instead. */
export const coreFunctions: Record<string, CoreHelper> = {
	min: (...values: unknown[]) => {
		const list = values.length === 1 ? valuesOf(values[0]) : values;
		return Math.min(...list.map(Number));
	},
	random: (values: unknown) => {
		const list = valuesOf(values);
		return list[Math.floor(Math.random() * list.length)];
	},
	range,
};

