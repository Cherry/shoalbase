import { env } from 'cloudflare:workers';

import { type CookieCipher, createCookieCipher } from '~/lib/auth';
import { type ServerConfig, loadServers } from '~/lib/servers';

// The cipher itself rather than its promise, which would never settle for other requests if the one that made it is cancelled.
let cipher: CookieCipher | undefined;
let servers: ServerConfig[] | undefined;

export const cookieCipher = async (): Promise<CookieCipher> => {
	if (cipher !== undefined) {
		return cipher;
	}
	const created = await createCookieCipher(env.PMA_COOKIE_SECRET);
	cipher = created;
	return created;
};

export const configuredServers = (): ServerConfig[] => {
	servers ??= loadServers(env.PMA_SERVERS);
	return servers;
};

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);
