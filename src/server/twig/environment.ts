// Parses phpMyAdmin's templates with Twing at build time, as phpMyAdmin 5.2.3's Template::getTwigEnvironment() does with Twig.
import {
	type TwingCallableArgument,
	type TwingEnvironment,
	type TwingTemplateNode,
	createArrayLoader,
	createArrayNode,
	createEnvironment,
	createFilter,
	createFunction,
	createFunctionNode,
	createOperator,
	createSource,
} from 'twing';

import { escapeBlockBodies } from './block-escaping.ts';
import {
	type ArgumentSpec,
	TRANS_FUNCTION,
	filterSignatures,
	functionSignatures,
} from './helpers.ts';
import { type SafeCalls, unwrapSafeCalls } from './safe-calls.ts';
import { createTransTagHandler } from './trans-tag.ts';

/** The function that the ~ operator parses to, because Twing's own operator does not cast like PHP. */
export const CONCAT_FUNCTION = '_php_concat';

// Twing only parses, so nothing ever calls what is registered here.
const notExecuted = async (): Promise<never> => {
	throw new Error('Templates are compiled, not executed.');
};

function toAccepted(specs: ArgumentSpec[]): TwingCallableArgument[] {
	return specs.map((spec) => {
		if (spec.length === 1) {
			return { name: spec[0] };
		}
		return { name: spec[0], defaultValue: spec[1] };
	});
}

export interface TemplateParser {
	/** Knows every function and filter with its parameters. */
	environment: TwingEnvironment;
	/** Parses a template and applies Twig's escaping rules where Twing's differ. */
	parse: (name: string, source: string) => TwingTemplateNode;
}

export function createTemplateParser(): TemplateParser {
	const safeCalls: SafeCalls = { html: new Set(), all: new Set([TRANS_FUNCTION]) };
	const environment = createEnvironment(createArrayLoader({}), { autoEscapingStrategy: 'html' });
	for (const [name, { parameters, safe }] of functionSignatures) {
		environment.addFunction(createFunction(name, notExecuted, toAccepted(parameters)));
		if (safe) {
			safeCalls.html.add(name);
		}
	}
	for (const [name, { parameters, safe }] of filterSignatures) {
		environment.addFilter(createFilter(name, notExecuted, toAccepted(parameters)));
		if (safe) {
			safeCalls.html.add(name);
		}
	}
	environment.addFunction(createFunction(CONCAT_FUNCTION, notExecuted, toAccepted([['left'], ['right']])));
	environment.addOperator(createOperator('~', 'BINARY', 40, ([left, right], line, column) => createFunctionNode(CONCAT_FUNCTION, createArrayNode([{ value: left }, { value: right }], line, column), line, column), 'LEFT'));
	environment.addTagHandler(createTransTagHandler());
	return {
		environment,
		parse: (name, source) => {
			const ast = environment.parse(environment.tokenize(createSource(name, source)));
			unwrapSafeCalls(ast, safeCalls);
			escapeBlockBodies(ast, safeCalls);
			return ast;
		},
	};
}
