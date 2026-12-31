// Twig's for loop ends with array_intersect_key($context, $_parent) + $_parent, but Twing keeps variables first set inside the loop.
import {
	type TwingConstantNode,
	type TwingExecutionContext,
	type TwingNameNode,
	type TwingNode,
	type TwingNodeExecutor,
	executeNode,
} from 'twing';

const SPECIAL_NAMES = new Set(['_self', '_context', '_charset']);

/**
 * Reads a variable straight from the context, because executeNode() copies the whole context for every read.
 * Returns undefined for the special names and for unknown variables, which executeNode() answers or reports itself.
 */
function readVariable(node: TwingNameNode, { context, environment, strict }: TwingExecutionContext): Promise<unknown> | undefined {
	const { name, isAlwaysDefined, shouldIgnoreStrictCheck, shouldTestExistence } = node.attributes;
	if (SPECIAL_NAMES.has(name)) {
		return undefined;
	}
	const source = context.has(name) ? context : environment.globals;
	const value: unknown = source.get(name);
	if (shouldTestExistence) {
		return Promise.resolve(value !== undefined);
	}
	if (value !== undefined || isAlwaysDefined) {
		return Promise.resolve(value);
	}
	if (shouldIgnoreStrictCheck || !strict) {
		return Promise.resolve(source.has(name) ? value : null);
	}
	return undefined;
}

async function executeScopedFor(node: TwingNode, executionContext: TwingExecutionContext): Promise<unknown> {
	const { context } = executionContext;
	const before = new Set([...context].map(([key]) => key));
	const result: unknown = await executeNode(node, executionContext);
	for (const [key] of context) {
		if (!before.has(key)) {
			context.delete(key);
		}
	}
	return result;
}

/** executeNode() that drops the variables a for loop introduced, as compiled Twig templates do, and reads variables and constants faster. */
export const phpScopedNodeExecutor: TwingNodeExecutor = (node, executionContext) => {
	if (node.type === 'name') {
		return readVariable(node as TwingNameNode, executionContext) ?? executeNode(node, executionContext);
	}
	if (node.type === 'constant') {
		return Promise.resolve((node as TwingConstantNode).attributes.value);
	}
	if (node.type === 'for') {
		return executeScopedFor(node, executionContext);
	}
	return executeNode(node, executionContext);
};
