// Compiles parsed templates to JavaScript at build time. Walking Twing's ASTs in the Worker took most of a page's CPU time.
// Each template becomes a synchronous function from its variables to its output; runtime.ts holds the value semantics.
import { getArguments } from './compile-arguments.ts';
import { CONCAT_FUNCTION, type TemplateParser } from './environment.ts';
import { filterSignatures, functionSignatures } from './helpers.ts';
import { phpString } from '../../lib/twig/php.ts';

import type { TwingBaseNode } from 'twing';

/** What the compiled code refers to, by the module that exports it. */
export const TEMPLATE_IMPORTS = {
	'core-filters.ts': ['coreFilters', 'coreFunctions'],
	'helpers.ts': ['helperFilters', 'helperFunctions'],
	'runtime.ts': [
		'Markup',
		'addNumbers',
		'advanceLoop',
		'attributeExists',
		'callMethod',
		'captureMarkup',
		'closeScope',
		'compareValues',
		'createLoop',
		'endsWith',
		'entriesOf',
		'escapeValue',
		'helperArgument',
		'isEmpty',
		'isIn',
		'isIterable',
		'isTruthy',
		'itemExists',
		'looselyEquals',
		'matchesPattern',
		'openScope',
		'printHtml',
		'printRaw',
		'printValue',
		'readAttribute',
		'readItem',
		'readVariable',
		'startsWith',
		'textOf',
		'toTemplateContext',
	],
};

/**
 * JavaScript for an expression and what is known about its value. The code of a `markup` expression yields the content,
 * and that of a `constant` is its JSON.
 */
interface Expression {
	code: string;
	type: 'any' | 'boolean' | 'number' | 'string' | 'markup' | 'constant';
	value?: unknown;
}

type Nodes = Record<string, TwingBaseNode>;
type Attributes = Record<string, unknown>;

const json = (value: unknown): string => JSON.stringify(value);
const childrenOf = (node: TwingBaseNode): Nodes => node.children;
const attributesOf = (node: TwingBaseNode): Attributes => node.attributes as Attributes;
const nameOf = (node: TwingBaseNode): string => String(attributesOf(node).name);

const BINARY_OPERATORS: Record<string, [operator: string, type: Expression['type']]> = {
	bitwise_or: ['|', 'number'],
	divide: ['/', 'number'],
	is_greater_than: ['>', 'boolean'],
	is_greater_than_or_equal_to: ['>=', 'boolean'],
	is_less_than: ['<', 'boolean'],
	is_less_than_or_equal_to: ['<=', 'boolean'],
	multiply: ['*', 'number'],
	subtract: ['-', 'number'],
};

const BINARY_FUNCTIONS: Record<string, [name: string, type: Expression['type']]> = {
	add: ['addNumbers', 'number'],
	ends_with: ['endsWith', 'boolean'],
	is_equal_to: ['looselyEquals', 'boolean'],
	is_in: ['isIn', 'boolean'],
	is_not_equal_to: ['!looselyEquals', 'boolean'],
	is_not_in: ['!isIn', 'boolean'],
	matches: ['matchesPattern', 'boolean'],
	range: ['coreFunctions.range', 'any'],
	spaceship: ['compareValues', 'number'],
	starts_with: ['startsWith', 'boolean'],
};

const STRING_FILTERS = new Set([
	'capitalize',
	'date',
	'format',
	'join',
	'json_encode',
	'lower',
	'number_format',
	'replace',
	'striptags',
	'title',
	'trim',
	'upper',
	'url_encode',
]);

// Nodes that carry nothing into the output: comments, and Twing's sandbox checks, which are off.
const IGNORED_NODES = new Set(['check_security', 'comment']);

/** Every node below and including this one. */
function *walk(node: TwingBaseNode): Generator<TwingBaseNode> {
	yield node;
	for (const child of Object.values(childrenOf(node))) {
		yield* walk(child);
	}
}

function pairsOf(node: TwingBaseNode): [TwingBaseNode, TwingBaseNode][] {
	const nodes = Object.values(childrenOf(node));
	return Array.from({ length: nodes.length / 2 }, (_, index) => [nodes[index * 2], nodes[index * 2 + 1]]);
}

const isStringLiteral = (code: string): boolean => /^"(?:[^"\\]|\\.)*"$/.test(code);

function constant(value: unknown): Expression {
	return { code: json(value) ?? 'undefined', type: 'constant', value };
}

/** The expression as the value a template variable would hold. */
function valueCode({ code, type }: Expression): string {
	return type === 'markup' ? `new Markup(${code})` : code;
}

/** The expression as an {% if %} condition. */
function conditionCode({ code, type }: Expression): string {
	return type === 'boolean' ? code : `isTruthy(${code})`;
}

class TemplateCompiler {
	private readonly name: string;
	private readonly parser: TemplateParser;
	private readonly lines: string[] = [];
	/** JavaScript strings waiting to be joined into one append. */
	private pending: string[] = [];
	/** The output variable in use; captures and filters write to one of their own. */
	private output = 'output';
	private counter = 0;

	constructor(name: string, parser: TemplateParser) {
		this.name = name;
		this.parser = parser;
	}

	private fail(message: string): never {
		throw new Error(`${this.name}: ${message}`);
	}

	private functionCode(parameters: string, body: TwingBaseNode, setup = '', tail = ''): string {
		const start = this.lines.length;
		this.statement(body);
		this.flush();
		const statements = this.lines.splice(start);
		return `(${parameters}) => {\n${setup}\nlet output = '';\n${statements.join('\n')}\nreturn output${tail};\n}`;
	}

	/** Queues output, joining literal text to the literal before it. */
	private append(code: string): void {
		const last = this.pending.at(-1);
		if (last !== undefined && isStringLiteral(last) && isStringLiteral(code)) {
			this.pending[this.pending.length - 1] = last.slice(0, -1) + code.slice(1);
		} else {
			this.pending.push(code);
		}
	}

	private flush(): void {
		if (this.pending.length > 0) {
			this.lines.push(`${this.output} += ${this.pending.join(' + ')};`);
			this.pending = [];
		}
	}

	private line(code: string): void {
		this.flush();
		this.lines.push(code);
	}

	/** A name for a JavaScript variable that no enclosing statement uses. */
	private variable(prefix: string): string {
		this.counter++;
		return `${prefix}${this.counter}`;
	}

	/** Runs statements that write to a variable of their own, whose name it returns. */
	private captured(body: TwingBaseNode): string {
		this.flush();
		const outer = this.output;
		const inner = this.variable('captured');
		this.line(`let ${inner} = '';`);
		this.output = inner;
		this.statement(body);
		this.flush();
		this.output = outer;
		return inner;
	}

	private statement(node: TwingBaseNode): void {
		const children = childrenOf(node);
		const type = node.type as string | null;
		if (type === null) {
			for (const child of Object.values(children)) {
				this.statement(child);
			}
			return;
		}
		if (IGNORED_NODES.has(type)) {
			return;
		}
		switch (type) {
			case 'text': {
				this.append(json(attributesOf(node).data));
				return;
			}
			case 'print': {
				this.append(this.printed(children.expression));
				return;
			}
			case 'do': {
				// Twing's escaper turns {{ a ? b : c }} into a statement whose branches print.
				this.append(this.printed(children.body));
				return;
			}
			case 'if': {
				this.ifStatement(children);
				return;
			}
			case 'for': {
				this.forStatement(children);
				return;
			}
			case 'set': {
				this.setStatement(node);
				return;
			}
			case 'include': {
				this.append(this.includeCode(this.expression(children.expression), children.variables, attributesOf(node).only !== true));
				return;
			}
			case 'block_reference': {
				this.append(`blocks[${json(nameOf(node))}](new Map(context), blocks)`);
				return;
			}
			case 'apply': {
				const captured = this.captured(children.body);
				let result: Expression = { code: captured, type: 'string' };
				for (const [filter, filterArguments] of pairsOf(children.filters).toReversed()) {
					result = this.filterCall(String(attributesOf(filter).value), result, filterArguments);
				}
				this.append(this.printedValue(result));
				return;
			}
			default: {
				this.fail(`{% ${type} %} is not supported`);
			}
		}
	}

	private ifStatement(children: Nodes): void {
		let keyword = 'if';
		for (const [condition, body] of pairsOf(children.tests)) {
			this.line(`${keyword} (${conditionCode(this.expression(condition))}) {`);
			this.statement(body);
			keyword = '} else if';
		}
		if (children.else !== undefined) {
			this.line('} else {');
			this.statement(children.else);
		}
		this.line('}');
	}

	/** Twig's for loop: afterwards its own variables are back to what they were, and those first set in the body are gone. */
	private forStatement({ keyTarget, valueTarget, sequence, body, else: otherwise }: Nodes): void {
		const nodes = [...walk(body)];
		// An include without "only" passes every variable on, so nothing may be left out then.
		const isOpen = nodes.some(node => (node.type as string) === 'block_reference' || this.passesContext(node));
		const reads = (name: string): boolean => isOpen || nodes.some(node => (node.type as string) === 'name' && nameOf(node) === name);
		const usesLoop = reads('loop');
		const usesParent = isOpen || nodes.some(node => (node.type as string) === 'constant' && attributesOf(node).value === 'parent');

		const scope = this.variable('scope');
		const items = this.variable('items');
		const key = this.variable('key');
		const value = this.variable('value');
		const targets: [string, string][] = [[nameOf(valueTarget), value]];
		if (reads(nameOf(keyTarget))) {
			targets.unshift([nameOf(keyTarget), key]);
		}
		const names = targets.map(([name]) => name);
		if (usesLoop) {
			names.push('loop');
		}
		const assigned = nodes.filter(node => (node.type as string) === 'assignment').map(node => nameOf(node));

		this.line(`const ${items} = ${valueCode(this.expression(sequence))};`);
		this.line(`const ${scope} = openScope(context, ${json(names)}, ${json([...new Set(assigned)].filter(name => !names.includes(name)))});`);
		const loop = this.variable('loop');
		if (usesLoop) {
			this.line(`const ${loop} = createLoop(${items}, ${usesParent ? 'new Map(context)' : 'null'});`);
			this.line(`context.set('loop', ${loop});`);
		}
		const isIterated = this.variable('iterated');
		if (otherwise !== undefined) {
			this.line(`let ${isIterated} = false;`);
		}
		this.line(`for (const [${key}, ${value}] of entriesOf(${items})) {`);
		for (const [name, code] of targets) {
			this.line(`context.set(${json(name)}, ${code});`);
		}
		this.statement(this.withoutLoopNode(body));
		if (usesLoop) {
			this.line(`advanceLoop(${loop});`);
		}
		if (otherwise !== undefined) {
			this.line(`${isIterated} = true;`);
		}
		this.line('}');
		if (otherwise !== undefined) {
			this.line(`if (!${isIterated}) {`);
			this.statement(otherwise);
			this.line('}');
		}
		this.line(`closeScope(context, ${scope});`);
	}

	private passesContext(node: TwingBaseNode): boolean {
		const type = node.type as string;
		if (type === 'include') {
			return attributesOf(node).only !== true;
		}
		return type === 'function' && attributesOf(node).operatorName === 'include';
	}

	/** Twing ends a loop's body with a node that advances `loop`, which forStatement() does itself. */
	private withoutLoopNode(body: TwingBaseNode): TwingBaseNode {
		const children = Object.entries(childrenOf(body)).filter(([, child]) => (child.type as string) !== 'for_loop');
		return { ...body, children: Object.fromEntries(children) } as TwingBaseNode;
	}

	private setStatement(node: TwingBaseNode): void {
		const { names, values } = childrenOf(node);
		const targets = Object.values(childrenOf(names)).map(target => json(nameOf(target)));
		if (targets.length !== 1) {
			this.fail('{% set %} with several variables is not supported');
		}
		if (attributesOf(node).captures === true) {
			this.line(`context.set(${targets[0]}, captureMarkup(${this.captured(values)}));`);
			return;
		}
		const [value] = Object.values(childrenOf(values));
		this.line(`context.set(${targets[0]}, ${valueCode(this.expression(value))});`);
	}

	/** The output of an included template, as a JavaScript string. */
	private includeCode(template: Expression, variables: TwingBaseNode | undefined, withContext: boolean): string {
		if (typeof template.value !== 'string') {
			this.fail('a template can only include one whose name is a constant');
		}
		const values = variables === undefined ? 'new Map()' : this.expression(variables).code;
		const isHash = (variables?.type as string) === 'hash' || variables === undefined;
		let context: string;
		if (withContext) {
			context = `new Map([...context, ...${isHash ? values : `entriesOf(${values})`}])`;
		} else if (isHash) {
			context = values;
		} else {
			context = `new Map(entriesOf(${values}))`;
		}
		return `templates[${template.code}](${context})`;
	}

	/** {{ expression }} as a JavaScript string. */
	private printed(node: TwingBaseNode): string {
		const children = childrenOf(node);
		const type = node.type as string;
		if (type === 'check_to_string') {
			return this.printed(children.value);
		}
		if (type === 'print') {
			return this.printed(children.expression);
		}
		if (type === 'conditional') {
			return `(${this.choiceCondition(children.expr1)} ? ${this.printed(children.expr2)} : ${this.printed(children.expr3)})`;
		}
		if (type === 'escape') {
			if (this.isRawFilter(children.body)) {
				return this.printed(children.body);
			}
			return this.printedEscaped(this.expression(children.body), String(attributesOf(node).strategy));
		}
		if (this.isRawFilter(node)) {
			const operand = this.expression(children.operand);
			return operand.type === 'any' || operand.type === 'number' ? `printRaw(${operand.code})` : this.printedValue(operand);
		}
		return this.printedValue(this.expression(node));
	}

	private isRawFilter(node: TwingBaseNode): boolean {
		return (node.type as string) === 'filter' && attributesOf(node).operatorName === 'raw';
	}

	private printedValue({ code, type, value }: Expression): string {
		if (type === 'constant') {
			return json(phpString(value));
		}
		if (type === 'string' || type === 'markup') {
			return code;
		}
		return `printValue(${code})`;
	}

	private printedEscaped(expression: Expression, strategy: string): string {
		if (expression.type === 'markup' || expression.type === 'boolean') {
			return this.printedValue(expression);
		}
		if (strategy === 'html') {
			return `printHtml(${expression.code})`;
		}
		return `printValue(escapeValue(${expression.code}, ${json(strategy)}))`;
	}

	/** The condition of `a ? b : c`, which Twing decides by JavaScript's rules, unlike that of an {% if %}. */
	private choiceCondition(node: TwingBaseNode): string {
		return valueCode(this.expression(node));
	}

	private expression(node: TwingBaseNode): Expression {
		const children = childrenOf(node);
		const attributes = attributesOf(node);
		const type = node.type as string;
		if (BINARY_OPERATORS[type] !== undefined) {
			const [operator, result] = BINARY_OPERATORS[type];
			return { code: `(${this.value(children.left)} ${operator} ${this.value(children.right)})`, type: result };
		}
		if (BINARY_FUNCTIONS[type] !== undefined) {
			const [name, result] = BINARY_FUNCTIONS[type];
			return { code: `${name}(${this.value(children.left)}, ${this.value(children.right)})`, type: result };
		}
		switch (type) {
			case 'constant': {
				return constant(attributes.value);
			}
			case 'check_to_string': {
				return this.expression(children.value);
			}
			case 'name': {
				return this.nameExpression(node);
			}
			case 'attribute_accessor': {
				return this.attributeExpression(node);
			}
			case 'array': {
				return { code: `[${pairsOf(node).map(([, value]) => this.value(value)).join(', ')}]`, type: 'any' };
			}
			case 'hash': {
				return { code: `new Map([${pairsOf(node).map(([key, value]) => `[${this.value(key)}, ${this.value(value)}]`).join(', ')}])`, type: 'any' };
			}
			case 'escape': {
				return { code: `escapeValue(${this.value(children.body)}, ${json(attributes.strategy)})`, type: 'any' };
			}
			case 'conditional':
			case 'nullish_coalescing': {
				return { code: `(${this.choiceCondition(children.expr1)} ? ${this.value(children.expr2)} : ${this.value(children.expr3)})`, type: 'any' };
			}
			case 'and':
			case 'or': {
				return this.logicalExpression(type === 'and' ? '&&' : '||', children);
			}
			case 'not': {
				return { code: `!${this.value(children.operand)}`, type: 'boolean' };
			}
			case 'negative': {
				return { code: `(-${this.value(children.operand)})`, type: 'number' };
			}
			case 'divide_and_floor': {
				return { code: `Math.floor(${this.value(children.left)} / ${this.value(children.right)})`, type: 'number' };
			}
			case 'arrow_function': {
				const names = Object.values(childrenOf(children.names)).map(name => nameOf(name));
				const assignments = names.map((name, index) => `context.set(${json(name)}, parameters[${index}]);`);
				return { code: `((...parameters) => { ${assignments.join(' ')} return ${this.value(children.body)}; })`, type: 'any' };
			}
			case 'test': {
				return this.testExpression(node);
			}
			case 'filter': {
				return this.filterCall(String(attributes.operatorName), this.expression(children.operand), children.arguments);
			}
			case 'function': {
				return this.functionCall(String(attributes.operatorName), children.arguments);
			}
			default: {
				return this.fail(`the expression "${type}" is not supported`);
			}
		}
	}

	private value(node: TwingBaseNode): string {
		return valueCode(this.expression(node));
	}

	private nameExpression(node: TwingBaseNode): Expression {
		const name = nameOf(node);
		if (name.startsWith('_') && name !== '_key') {
			this.fail(`the special variable "${name}" is not supported`);
		}
		if (attributesOf(node).shouldTestExistence === true) {
			return { code: `(context.get(${json(name)}) !== undefined)`, type: 'boolean' };
		}
		return { code: `readVariable(context, ${json(name)})`, type: 'any' };
	}

	private attributeExpression(node: TwingBaseNode): Expression {
		const { target, attribute, arguments: callArguments } = childrenOf(node);
		const { type, shouldTestExistence } = attributesOf(node);
		const object = this.value(target);
		const name = this.expression(attribute);
		if (type === 'array' || typeof name.value === 'number') {
			if (shouldTestExistence === true) {
				return { code: `itemExists(${object}, ${valueCode(name)})`, type: 'boolean' };
			}
			return { code: `readItem(${object}, ${valueCode(name)})`, type: 'any' };
		}
		if (shouldTestExistence === true) {
			return { code: `attributeExists(${object}, ${name.code})`, type: 'boolean' };
		}
		if (type === 'method') {
			return { code: `callMethod(${object}, ${name.code}, ${this.value(callArguments)})`, type: 'any' };
		}
		return { code: `readAttribute(${object}, ${name.code})`, type: 'any' };
	}

	private logicalExpression(operator: string, { left, right }: Nodes): Expression {
		const operands = [this.expression(left), this.expression(right)];
		const code = `(${operands.map(operand => valueCode(operand)).join(` ${operator} `)})`;
		if (operands.every(operand => operand.type === 'boolean')) {
			return { code, type: 'boolean' };
		}
		return { code: `!!${code}`, type: 'boolean' };
	}

	private testExpression(node: TwingBaseNode): Expression {
		const { operand, arguments: testArguments } = childrenOf(node);
		const name = String(attributesOf(node).operatorName);
		const value = this.expression(operand);
		switch (name) {
			case 'defined': {
				return value.type === 'boolean' ? value : { code: `!!${valueCode(value)}`, type: 'boolean' };
			}
			case 'empty': {
				return { code: `isEmpty(${valueCode(value)})`, type: 'boolean' };
			}
			case 'iterable': {
				return { code: `isIterable(${valueCode(value)})`, type: 'boolean' };
			}
			case 'null': {
				return { code: `(${valueCode(value)} === null)`, type: 'boolean' };
			}
			case 'same as': {
				return { code: `(${valueCode(value)} === ${this.value(pairsOf(testArguments)[0][1])})`, type: 'boolean' };
			}
			default: {
				return this.fail(`the test "${name}" is not supported`);
			}
		}
	}

	private filterCall(name: string, operand: Expression, callArguments: TwingBaseNode): Expression {
		const filter = this.parser.environment.filters.get(name) ?? this.fail(`unknown filter "${name}"`);
		const values = getArguments(`filter "${name}"`, callArguments, filter);
		if (filterSignatures.has(name)) {
			const operandCode = operand.type === 'any' ? `helperArgument(${operand.code})` : operand.code;
			return { code: `helperFilters.${name}(${[operandCode, ...values.map(value => this.helperArgument(value))].join(', ')})`, type: 'any' };
		}
		const code = [valueCode(operand), ...values.map(value => ('node' in value ? this.value(value.node) : json(value.constant)))].join(', ');
		if (name === 'length') {
			return { code: `coreFilters.length(${code})`, type: 'number' };
		}
		return { code: `coreFilters.${name}(${code})`, type: STRING_FILTERS.has(name) ? 'string' : 'any' };
	}

	private functionCall(name: string, callArguments: TwingBaseNode): Expression {
		if (name === 'constant') {
			// Templates only ask for PHP's JSON flags, which controllers pass as variables.
			return { code: `readVariable(context, ${this.value(pairsOf(callArguments)[0][1])})`, type: 'any' };
		}
		if (name === CONCAT_FUNCTION) {
			return { code: `(${this.concatenated(callArguments).join(' + ')})`, type: 'string' };
		}
		if (name === 'include') {
			const [template, variables, ...others] = pairsOf(callArguments).map(([, value]) => value);
			if (others.length > 0) {
				this.fail('include() is only supported with a template and its variables');
			}
			return { code: this.includeCode(this.expression(template), variables, true), type: 'markup' };
		}
		const callable = this.parser.environment.functions.get(name) ?? this.fail(`unknown function "${name}"`);
		const values = getArguments(`function "${name}"`, callArguments, callable);
		const signature = functionSignatures.get(name);
		if (signature === undefined) {
			return { code: `coreFunctions.${name}(${values.map(value => ('node' in value ? this.value(value.node) : json(value.constant))).join(', ')})`, type: 'any' };
		}
		const call = `helperFunctions.${name}(${values.map(value => this.helperArgument(value)).join(', ')})`;
		if (signature.template !== undefined) {
			return { code: `templates[${json(signature.template)}](toTemplateContext(${call}))`, type: 'string' };
		}
		return { code: call, type: 'any' };
	}

	/** The operands of a chain of ~ operators, each as a JavaScript string. */
	private concatenated(callArguments: TwingBaseNode): string[] {
		return pairsOf(callArguments).flatMap(([, operand]) => {
			if ((operand.type as string) === 'function' && attributesOf(operand).operatorName === CONCAT_FUNCTION) {
				return this.concatenated(childrenOf(operand).arguments);
			}
			const { code, type, value } = this.expression(operand);
			if (type === 'constant') {
				return json(phpString(value));
			}
			return type === 'string' || type === 'markup' ? code : `textOf(${code})`;
		});
	}

	/** An argument as helpers expect it: a plain string, array or object. Literals are written that way from the start. */
	private helperArgument(argument: { node: TwingBaseNode; } | { constant: unknown; }): string {
		if ('constant' in argument) {
			return json(argument.constant);
		}
		const { node } = argument;
		const children = childrenOf(node);
		const type = node.type as string;
		if (type === 'hash') {
			return `{ ${pairsOf(node).map(([key, value]) => `[${this.value(key)}]: ${this.helperArgument({ node: value })}`).join(', ')} }`;
		}
		if (type === 'array') {
			return `[${pairsOf(node).map(([, value]) => this.helperArgument({ node: value })).join(', ')}]`;
		}
		if (type === 'conditional') {
			return `(${this.choiceCondition(children.expr1)} ? ${this.helperArgument({ node: children.expr2 })} : ${this.helperArgument({ node: children.expr3 })})`;
		}
		const expression = this.expression(node);
		return expression.type === 'any' ? `helperArgument(${expression.code})` : expression.code;
	}

	compile(template: TwingBaseNode): string {
		const { body, parent } = childrenOf(template);
		const blocks = Object.entries(childrenOf(childrenOf(template).blocks));
		if (blocks.length === 0 && parent === undefined) {
			return this.functionCode('context', body);
		}
		const own = blocks.map(([name, block]) => `${json(name)}: ${this.functionCode('context, blocks', childrenOf(block).body)}`);
		// A child's blocks replace those of the templates it extends.
		const setup = `const blocks = { ${own.join(', ')}, ...overrides };`;
		let tail = '';
		if (parent !== undefined) {
			tail = ` + templates[${this.expression(parent).code}](context, blocks)`;
		}
		return this.functionCode('context, overrides', body, setup, tail);
	}
}

/** The templates as a JavaScript object literal of functions, which refer to TEMPLATE_IMPORTS and to the object as `templates`. */
export function compileTemplates(sources: Record<string, string>, parser: TemplateParser): string {
	const templates = Object.entries(sources).map(([name, source]) => `${json(name)}: ${new TemplateCompiler(name, parser).compile(parser.parse(name, source))}`);
	return `{\n${templates.join(',\n')}\n}`;
}
