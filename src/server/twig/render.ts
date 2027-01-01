// Renders phpMyAdmin templates, which scripts/precompile-templates.ts compiled to functions.
import { withTemplateState } from './helpers.ts';
import { toTemplateContext } from './runtime.ts';
import { type TemplateStateInput, createTemplateState } from './state.ts';
import { templates, themeImages } from '../../generated/twig-templates.js';

const themeImageSets = new Map(Object.entries(themeImages).map(([theme, files]) => [theme, new Set(files)]));
const defaultThemeImages = themeImageSets.get('pmahomme') ?? new Set<string>();

/** The files under a theme's img/ directory, for Theme::getImgPath()'s is_readable() check. */
export function themeImageSet(theme: string): ReadonlySet<string> {
	return themeImageSets.get(theme) ?? new Set();
}

/**
 * Renders a template by its phpMyAdmin name, with or without the ".twig" suffix (e.g. "login/form").
 * `state` carries the request globals (token, server, lang, $cfg) that helper functions read.
 */
export async function renderTemplate(name: string, context: Record<string, unknown>, state: TemplateStateInput = {}): Promise<string> {
	const templateName = name.endsWith('.twig') ? name : `${name}.twig`;
	if (!Object.hasOwn(templates, templateName)) {
		throw new Error(`Unknown template "${templateName}"`);
	}
	return withTemplateState(createTemplateState({ themeImages: defaultThemeImages, ...state }), () => templates[templateName](toTemplateContext(context)));
}
