// The Worker entry: Astro renders every request, and the Durable Object classes are exported for their bindings in wrangler.jsonc.
import { handle } from '@astrojs/cloudflare/handler';

export { LoginLimiter } from '~/server/login-limiter';
export { PmaSessionObject } from '~/server/session-object';

export default {
	fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> {
		return handle(request, env, context);
	},
};
