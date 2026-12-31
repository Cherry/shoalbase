// Renders phpMyAdmin templates from ASTs precompiled by scripts/precompile-templates.ts; nothing is parsed at runtime.
import { AsyncLocalStorage } from 'node:async_hooks';

import { createPmaEnvironment } from './environment.ts';
import { phpScopedNodeExecutor } from './php-loop-scope.ts';
import { type TemplateState, type TemplateStateInput, createTemplateState } from './state.ts';
import generated from '../../generated/twig-templates.js';
import { toTwigContext } from '../../lib/twig/values.ts';

import type {
	TwingCache,
	TwingEnvironment,
	TwingTemplate,
	TwingTemplateNode,
} from 'twing';

const parsedTemplates = new Map<string, TwingTemplateNode>();

// Parsing the JSON lazily keeps Worker startup from paying for all 270 templates.
const astCache: TwingCache = {
	write: async () => {},
	load: async (key) => {
		let ast = parsedTemplates.get(key);
		if (ast === undefined && Object.hasOwn(generated.templates, key)) {
			ast = JSON.parse(generated.templates[key]) as TwingTemplateNode;
			parsedTemplates.set(key, ast);
		}
		return ast ?? null;
	},
	// A timestamp newer than any source keeps the array loader's isFresh() true, so sources are never read.
	getTimestamp: async () => Number.MAX_SAFE_INTEGER,
};

const templateNames = Object.fromEntries(Object.keys(generated.templates).map(name => [name, '']));
const themeImageSets = new Map(Object.entries(generated.themeImages).map(([theme, files]) => [theme, new Set(files)]));
const themeImages = themeImageSets.get('pmahomme') ?? new Set<string>();

/** The files under a theme's img/ directory, for Theme::getImgPath()'s is_readable() check. */
export function themeImageSet(theme: string): ReadonlySet<string> {
	return themeImageSets.get(theme) ?? new Set();
}

// One isolate serves many requests at once, so the state of one render must not reach the helpers of another.
const renderState = new AsyncLocalStorage<TemplateState>();
let environment: TwingEnvironment | undefined;
// Holds templates, not promises: one that belongs to a request the runtime cancelled would never settle for the others.
const loadedTemplates = new Map<string, TwingTemplate>();

// Creating the environment registers every filter and function, which is far too slow to repeat for each of a page's templates.
function pmaEnvironment(): TwingEnvironment {
	environment ??= createPmaEnvironment({
		templates: templateNames,
		state: () => renderState.getStore() ?? createTemplateState({ themeImages }),
		cache: astCache,
	});
	return environment;
}

/** Twing's template loader, but keeping each template; its own one starts over for every render. */
async function loadTemplate(name: string): Promise<TwingTemplate> {
	const loaded = loadedTemplates.get(name);
	if (loaded !== undefined) {
		return loaded;
	}
	const template = await pmaEnvironment().loadTemplate(name);
	loadedTemplates.set(name, template);
	return template;
}

/**
 * Renders a template by its phpMyAdmin name, with or without the ".twig" suffix (e.g. "login/form").
 * `state` carries the request globals (token, server, lang, $cfg) that helper functions read.
 */
export async function renderTemplate(name: string, context: Record<string, unknown>, state: TemplateStateInput = {}): Promise<string> {
	const templateName = name.endsWith('.twig') ? name : `${name}.twig`;
	if (!Object.hasOwn(generated.templates, templateName)) {
		throw new Error(`Unknown template "${templateName}"`);
	}
	// env.render() would do the same, but its options type leaves out the node executor that template.render() forwards to includes.
	const template = await loadTemplate(templateName);
	return renderState.run(
		createTemplateState({ themeImages, ...state }),
		() => template.render(pmaEnvironment(), toTwigContext(context), { nodeExecutor: phpScopedNodeExecutor, templateLoader: loadTemplate }),
	);
}
