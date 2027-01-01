// Matches the arguments of a filter or function call in a template to its parameters, as Twig does at compile time.
import type { TwingBaseNode, TwingCallableArgument } from 'twing';

export type CallArgument = { node: TwingBaseNode; } | { constant: unknown; };

interface Callable {
	acceptedArguments: TwingCallableArgument[];
	isVariadic: boolean;
}

/** One value for each parameter in order, then the rest of a variadic call; `what` names the callable in errors. */
export function getArguments(what: string, callArguments: TwingBaseNode, { acceptedArguments, isVariadic }: Callable): CallArgument[] {
	const nodes = Object.values(callArguments.children);
	const given = new Map<number | string, TwingBaseNode>();
	for (let index = 0; index < nodes.length; index += 2) {
		given.set((nodes[index].attributes as { value: number | string; }).value, nodes[index + 1]);
	}
	let position = 0;
	const values = acceptedArguments.map(({ name, defaultValue }): CallArgument => {
		const key = given.has(name) ? name : position++;
		const node = given.get(key);
		if (node !== undefined) {
			given.delete(key);
			return { node };
		}
		if (defaultValue === undefined) {
			throw new Error(`The argument "${name}" of the ${what} is required.`);
		}
		return { constant: defaultValue };
	});
	if (given.size > 0 && !isVariadic) {
		throw new Error(`Unknown arguments for the ${what}: ${given.keys().toArray().join(', ')}.`);
	}
	return [...values, ...given.values().map((node) => {
		return { node };
	})];
}
