// Template data for the server pages: Maps keep PHP's key order, and their values must become Twig arrays too.
import { isHash } from '../../twig/values.ts';

/** toTwigValue() that also descends into Maps, so nested rows behave like PHP arrays. */
export function deepTwigValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(item => deepTwigValue(item));
	}
	let entries: Iterable<[unknown, unknown]>;
	if (value instanceof Map) {
		entries = value;
	} else if (isHash(value)) {
		entries = Object.entries(value);
	} else {
		return value;
	}
	const converted = new Map<unknown, unknown>();
	for (const [key, item] of entries) {
		converted.set(key, deepTwigValue(item));
	}
	return converted;
}

/** The variables of one template render, converted with deepTwigValue(). */
export function twigVariables(variables: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(variables).map(([key, value]) => [key, deepTwigValue(value)]));
}
