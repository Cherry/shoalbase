// What the compiled templates (compile.ts) call while they render: Twig's value semantics, kept as Twing implements them.
import { htmlspecialchars, phpString } from '../../lib/twig/php.ts';
import { toTwigValue } from '../../lib/twig/values.ts';

type Entry = [unknown, unknown];
export type TemplateContext = Map<string, unknown>;

/** Twig's Markup: a string that autoescaping leaves alone. */
export class Markup {
	constructor(readonly content: string) {}

	toString(): string {
		return this.content;
	}

	toJSON(): string {
		return this.content;
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/** The key and value pairs of anything Twig can loop over; everything else counts as empty. */
export function entriesOf(value: unknown): Iterable<Entry> {
	if (value instanceof Map || Array.isArray(value)) {
		return value.entries();
	}
	if (isPlainObject(value)) {
		return Object.entries(value);
	}
	if (typeof value === 'object' && value !== null && Symbol.iterator in value) {
		return [...value as Iterable<unknown>].entries();
	}
	return [];
}

export function isTraversable(value: unknown): value is object {
	return typeof value === 'object' && value !== null && (isPlainObject(value) || Symbol.iterator in value);
}

export function toMap(value: unknown): Map<unknown, unknown> {
	return new Map(entriesOf(value));
}

/** A PHP array read from a variable is a hash, so lists become Maps with numeric keys. */
function phpArray(value: unknown): unknown {
	return Array.isArray(value) ? new Map(value.entries()) : value;
}

/** array_merge(): numeric keys are renumbered and string keys overwrite. */
export function mergeMaps(first: Map<unknown, unknown>, second: Map<unknown, unknown>): Map<unknown, unknown> {
	const result = new Map<unknown, unknown>();
	let index = 0;
	for (const source of [first, second]) {
		for (const [key, value] of source) {
			result.set(typeof key === 'number' ? index++ : key, value);
		}
	}
	return result;
}

export function readVariable(context: TemplateContext, name: string): unknown {
	const value = context.get(name);
	if (value === undefined && !context.has(name)) {
		return null;
	}
	return value;
}

function arrayKey(key: unknown): unknown {
	if (typeof key === 'boolean') {
		return Number(key);
	}
	if (typeof key === 'number') {
		return Math.trunc(key);
	}
	return key;
}

function hasItem(target: unknown, key: unknown): boolean {
	if (target instanceof Map) {
		return target.has(key);
	}
	if (Array.isArray(target)) {
		return typeof key === 'number' && target.length > key;
	}
	return isPlainObject(target) && Reflect.has(target, key as PropertyKey);
}

/** `target[key]`, or undefined when there is no such key. */
export function readItem(target: unknown, key: unknown): unknown {
	const name = arrayKey(key);
	if (target instanceof Map) {
		return phpArray(target.get(name));
	}
	if (hasItem(target, name)) {
		return phpArray((target as Record<PropertyKey, unknown>)[name as PropertyKey]);
	}
	return undefined;
}

/** `target[key] is defined`. */
export function itemExists(target: unknown, key: unknown): boolean {
	return hasItem(target, arrayKey(key));
}

type Method = (...args: unknown[]) => unknown;

type PhpObject = Record<string, unknown>;

function methodNames(target: PhpObject): string[] {
	const names = new Set<string>();
	for (let holder: PhpObject | null = target; holder !== null; holder = Object.getPrototypeOf(holder) as PhpObject | null) {
		for (const name of Object.getOwnPropertyNames(holder)) {
			if (typeof Reflect.get(target, name) === 'function') {
				names.add(name);
			}
		}
	}
	return [...names];
}

/** Twig's method lookup: the name itself, then getName(), isName() and hasName(), ignoring case. */
function findMethod(target: PhpObject, attribute: string): Method | undefined {
	const direct: unknown = Reflect.get(target, attribute);
	if (typeof direct === 'function') {
		return direct as Method;
	}
	const wanted = attribute.toLowerCase();
	const names = methodNames(target);
	for (const candidate of [wanted, `get${wanted}`, `is${wanted}`, `has${wanted}`]) {
		const name = names.find(method => method.toLowerCase() === candidate);
		if (name !== undefined) {
			return Reflect.get(target, name) as Method;
		}
	}
	return undefined;
}

const isCallable = (target: unknown): target is PhpObject => typeof target === 'object' && target !== null && !(target instanceof Map) && !Array.isArray(target);

/** `target.name(...)`. */
export function callMethod(target: unknown, name: string, args: unknown[]): unknown {
	const method = isCallable(target) ? findMethod(target, name) : undefined;
	if (method === undefined) {
		return undefined;
	}
	const result = method.apply(target, args);
	if (result instanceof Promise) {
		throw new TypeError(`Templates render synchronously, so ${name}() must not return a promise.`);
	}
	return result;
}

/** `target.name`: an array key, a property or a method without arguments. */
export function readAttribute(target: unknown, name: string): unknown {
	if (target instanceof Map) {
		return phpArray(target.get(name));
	}
	if (!isCallable(target)) {
		return undefined;
	}
	const value: unknown = Reflect.get(target, name);
	if (value !== undefined && (typeof value !== 'function' || isPlainObject(target))) {
		return phpArray(value);
	}
	if (Reflect.has(target, name) && typeof value !== 'function') {
		return value;
	}
	return callMethod(target, name, []);
}

/** `target.name is defined`. */
export function attributeExists(target: unknown, name: string): boolean {
	if (!isCallable(target)) {
		return hasItem(target, name);
	}
	return Reflect.has(target, name) || findMethod(target, name) !== undefined;
}

/** The condition of an {% if %}, where '0' and empty arrays are false as in PHP. */
export function isTruthy(value: unknown): boolean {
	if (value === '0') {
		return false;
	}
	if (value instanceof Map) {
		return value.size > 0;
	}
	if (Array.isArray(value)) {
		return value.length > 0;
	}
	return Boolean(value) || Number.isNaN(value);
}

/** `is empty`. */
export function isEmpty(value: unknown): boolean {
	if (typeof value === 'number') {
		return false;
	}
	if (!value) {
		return true;
	}
	if (value instanceof Map) {
		return value.size === 0;
	}
	if (value instanceof Markup) {
		return value.content === '';
	}
	if (typeof value !== 'object') {
		return false;
	}
	if (isTraversable(value)) {
		return [...entriesOf(value)].length === 0;
	}
	return String(value) === '';
}

/** `is iterable`. */
export function isIterable(value: unknown): boolean {
	return typeof value === 'object' && value !== null && Symbol.iterator in value;
}

function equalsNull(value: unknown): boolean {
	if (value instanceof Map) {
		return value.size === 0;
	}
	return ([null, false, 0, ''] as unknown[]).includes(value);
}

function equalsBoolean(flag: boolean, value: unknown): boolean {
	if (typeof value === 'boolean') {
		return flag === value;
	}
	if (typeof value === 'number') {
		return flag === (value !== 0);
	}
	if (typeof value === 'string') {
		if (value.length > 1) {
			return flag;
		}
		return flag === (value !== '' && value !== '0');
	}
	if (value instanceof Map) {
		return flag === value.size > 0;
	}
	return flag;
}

function equalsNumber(number: number, value: unknown): boolean {
	if (typeof value === 'number') {
		return number === value;
	}
	if (typeof value === 'string') {
		return number === (Number.parseFloat(value) || 0);
	}
	return false;
}

function equalMaps(left: Map<unknown, unknown>, right: unknown): boolean {
	if (!(right instanceof Map) || left.size !== right.size) {
		return false;
	}
	// eslint-disable-next-line @typescript-eslint/no-use-before-define -- arrays compare by their items, which may be arrays again
	return [...left].every(([key, value]) => looselyEquals(value, right.get(key)));
}

const operand = (value: unknown): unknown => (value instanceof Markup ? value.content : phpArray(value));

/** PHP's == for the values templates compare. */
export function looselyEquals(first: unknown, second: unknown): boolean {
	const left = operand(first);
	const right = operand(second);
	if (typeof left === 'string' && typeof right === 'string') {
		return left === right;
	}
	if (left === null) {
		return equalsNull(right);
	}
	if (right === null) {
		return equalsNull(left);
	}
	if (typeof left === 'boolean') {
		return equalsBoolean(left, right);
	}
	if (typeof right === 'boolean') {
		return equalsBoolean(right, left);
	}
	if (typeof left === 'number') {
		return equalsNumber(left, right);
	}
	if (typeof right === 'number') {
		return equalsNumber(right, left);
	}
	if (left instanceof Map) {
		return equalMaps(left, right);
	}
	return left === right;
}

/** `needle in haystack`. */
export function isIn(value: unknown, haystack: unknown): boolean {
	const needle = value instanceof Markup ? value.content : value;
	const container = haystack instanceof Markup ? haystack.content : haystack;
	if (typeof container === 'string') {
		return (typeof needle === 'string' || typeof needle === 'number') && container.includes(String(needle));
	}
	for (const [, item] of entriesOf(container)) {
		if (looselyEquals(item, needle)) {
			return true;
		}
	}
	return false;
}

/** `a starts with b`, which is false for anything but strings. */
export function startsWith(text: unknown, start: unknown): boolean {
	return typeof text === 'string' && typeof start === 'string' && text.startsWith(start);
}

/** `a ends with b`. */
export function endsWith(text: unknown, end: unknown): boolean {
	return typeof text === 'string' && typeof end === 'string' && text.endsWith(end);
}

const patterns = new Map<string, RegExp>();

/** `subject matches pattern` for a PCRE pattern with delimiters. */
export function matchesPattern(subject: unknown, pattern: unknown): boolean {
	const source = phpString(pattern);
	let expression = patterns.get(source);
	if (expression === undefined) {
		const end = source.lastIndexOf(source[0]);
		expression = new RegExp(source.slice(1, end).replaceAll('[[:space:]]', String.raw`\s`), source.slice(end + 1));
		patterns.set(source, expression);
	}
	return expression.test(phpString(subject));
}

/** `a <=> b`. */
export function compareValues(left: unknown, right: unknown): number {
	if (looselyEquals(left, right)) {
		return 0;
	}
	return (left as string) < (right as string) ? -1 : 1;
}

/** `a + b`, which PHP refuses for text. */
export function addNumbers(left: unknown, right: unknown): number {
	if (typeof left === 'string' || typeof right === 'string') {
		throw new TypeError('Unsupported operand type "string" in a template addition.');
	}
	return (left as number) + (right as number);
}

/** What `{{ value }}` sends to the page for a value that is already escaped. */
export function printValue(value: unknown): string {
	if (typeof value === 'string') {
		return value;
	}
	if (!value && typeof value !== 'number') {
		return '';
	}
	if (value === true) {
		return '1';
	}
	return Array.isArray(value) ? 'Array' : String(value);
}

/** `{% set x %}...{% endset %}`: Twig marks captured output as safe, unless there is none. */
export function captureMarkup(output: string): Markup | string {
	return output === '' ? '' : new Markup(output);
}

/** The raw filter: an object passes through, so that its methods stay reachable. */
export function rawValue(value: unknown): unknown {
	if (typeof value === 'object' && value !== null) {
		return value;
	}
	return new Markup(phpString(value));
}

/** `{{ value|raw }}`. */
export function printRaw(value: unknown): string {
	if (typeof value === 'number') {
		return phpString(value);
	}
	return printValue(value);
}

const JS_SHORT_ESCAPES: Record<string, string> = {
	'\\': '\\\\',
	'/': String.raw`\/`,
	'\b': String.raw`\b`,
	'\f': String.raw`\f`,
	'\n': String.raw`\n`,
	'\r': String.raw`\r`,
	'\t': String.raw`\t`,
};

// Without the u flag a character outside the BMP arrives as its two surrogates, which is how JavaScript escapes it.
function escapeJs(text: string): string {
	return text.replaceAll(/[^\w,.]/g, (character) => {
		const code = (character.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, '0');
		return JS_SHORT_ESCAPES[character] ?? String.raw`\u${code}`;
	});
}

const ATTRIBUTE_ENTITIES: Record<string, string> = { '"': '&quot;', '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function escapeAttribute(text: string): string {
	return text.replaceAll(/[^\w,.-]/gu, (character) => {
		const code = character.codePointAt(0) as number;
		if ((code <= 0x1F && !'\t\n\r'.includes(character)) || (code >= 0x7F && code <= 0x9F)) {
			return '&#xFFFD;';
		}
		const hex = code.toString(16).toUpperCase();
		return ATTRIBUTE_ENTITIES[character] ?? `&#x${hex.length % 2 === 1 && hex.length < 4 ? '0' : ''}${hex};`;
	});
}

/** PHP's rawurlencode(). */
function rawUrlEncode(text: string): string {
	return encodeURIComponent(text).replaceAll(/[!'()*]/g, character => `%${(character.codePointAt(0) as number).toString(16).toUpperCase()}`);
}

const ESCAPERS: Record<string, (text: string) => string> = {
	html: htmlspecialchars,
	html_attr: escapeAttribute,
	js: escapeJs,
	url: rawUrlEncode,
};

/** Autoescaping: Markup and booleans pass through, and everything else becomes escaped text. */
export function escapeValue(value: unknown, strategy: string): unknown {
	if (typeof value === 'boolean' || value instanceof Markup) {
		return value;
	}
	if (value === null || value === undefined) {
		return '';
	}
	return ESCAPERS[strategy](String(value));
}

/** `{{ value }}` with the html strategy, which is nearly every print. */
export function printHtml(value: unknown): string {
	if (typeof value === 'string') {
		return htmlspecialchars(value);
	}
	return printValue(escapeValue(value, 'html'));
}

/** What a helper written against PHP arrays receives for a template value. */
export function helperArgument(value: unknown): unknown {
	if (typeof value !== 'object' || value === null) {
		return value;
	}
	if (value instanceof Markup) {
		return value.content;
	}
	if (value instanceof Map) {
		const result: Record<string, unknown> = {};
		for (const [key, item] of value) {
			result[String(key)] = helperArgument(item);
		}
		return result;
	}
	if (Array.isArray(value)) {
		return value.map(item => helperArgument(item));
	}
	return value;
}

/** An operand of the ~ operator as PHP casts it. */
export function textOf(value: unknown): string {
	return typeof value === 'string' ? value : phpString(helperArgument(value));
}

export function toTemplateContext(variables: Record<string, unknown>): TemplateContext {
	return new Map(Object.entries(variables).map(([name, value]) => [name, toTwigValue(value)]));
}

function lengthOf(items: unknown): number {
	if (items instanceof Map) {
		return items.size;
	}
	return Array.isArray(items) ? items.length : [...entriesOf(items)].length;
}

/** The `loop` variable of a for loop, before its first item. */
export function createLoop(items: unknown, parent: TemplateContext | null): Map<string, unknown> {
	const length = lengthOf(items);
	return new Map<string, unknown>([
		['parent', parent],
		['index0', 0],
		['index', 1],
		['first', true],
		['revindex0', length - 1],
		['revindex', length],
		['length', length],
		['last', length === 1],
	]);
}

export function advanceLoop(loop: Map<string, unknown>): void {
	const index = loop.get('index') as number;
	const length = loop.get('length') as number;
	loop.set('index0', index);
	loop.set('index', index + 1);
	loop.set('first', false);
	loop.set('revindex0', length - index - 1);
	loop.set('revindex', length - index);
	loop.set('last', index + 1 === length);
}

/** What a loop has to undo in the context. */
type Scope = [name: string, existed: boolean, isRestored: boolean, value: unknown][];

/** Remembers the variables a for loop sets itself, which get their value back, and those its body sets, which only go away again if they are new. */
export function openScope(context: TemplateContext, own: string[], assigned: string[]): Scope {
	return [
		...own.map((name): Scope[number] => [name, context.has(name), true, context.get(name)]),
		...assigned.map((name): Scope[number] => [name, context.has(name), false, undefined]),
	];
}

export function closeScope(context: TemplateContext, scope: Scope): void {
	for (const [name, existed, isRestored, value] of scope) {
		if (!existed) {
			context.delete(name);
		} else if (isRestored) {
			context.set(name, value);
		}
	}
}
