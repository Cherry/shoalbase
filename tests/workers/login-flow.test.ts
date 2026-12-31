// The login limit as attemptLogin() applies it, with the real LoginLimiter and a stand-in for the MySQL server.
import { env } from 'cloudflare:workers';
import {
	afterEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import type { LoginAttempt } from '~/server/login-flow';

import { MAX_FAILED_LOGINS, loginLimitKey } from '~/lib/login-limit';
import { attemptLogin } from '~/server/login-flow';
import { connectFromWorker } from '~/server/mysql-connector';
import { requestCookies } from '~/server/session-runtime';

vi.mock('~/server/mysql-connector', () => {
	return { connectFromWorker: vi.fn() };
});

const refused = Object.assign(new Error('Access denied'), { sqlState: '28000' });
const unreachable = new Error('connect ETIMEDOUT');

/** Makes the MySQL server accept every login, or fail it with `error`. */
function serverAnswers(error?: Error): void {
	vi.mocked(connectFromWorker).mockImplementation(async () => {
		if (error !== undefined) {
			throw error;
		}
		return { end: async () => {} } as Awaited<ReturnType<typeof connectFromWorker>>;
	});
}

function login(clientAddress: string): Promise<LoginAttempt> {
	const cookies = requestCookies(() => {}, new URL('https://pma.test/'), {} as App.Locals);
	return attemptLogin(cookies, { username: 'customer', password: 'secret', server: '1', access: {}, clientAddress });
}

async function failLogins(clientAddress: string, count: number): Promise<void> {
	serverAnswers(refused);
	for (let attempt = 0; attempt < count; attempt++) {
		await login(clientAddress);
	}
}

/** Lets forgive() fail, as when the object is reset between the two calls. */
function breakForgive(clientAddress: string): void {
	const limiter = env.LOGIN_LIMITS.getByName(loginLimitKey(clientAddress));
	vi.spyOn(env.LOGIN_LIMITS, 'getByName').mockReturnValue({
		begin: () => limiter.begin(),
		forgive: async () => {
			throw new Error('The object was reset.');
		},
		alarm: () => limiter.alarm(),
	});
	vi.spyOn(console, 'error').mockImplementation(() => {});
}

describe('attemptLogin', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('refuses even the right password after too many wrong ones', async () => {
		await failLogins('192.0.2.1', MAX_FAILED_LOGINS);
		serverAnswers();
		const attempt = await login('192.0.2.1');
		expect(attempt).toMatchObject({ status: 'failed', form: { retryAfterSeconds: expect.any(Number) } });
	});

	it('does not count successful logins or an unreachable server', async () => {
		await failLogins('192.0.2.2', MAX_FAILED_LOGINS - 1);
		for (const error of [undefined, unreachable, undefined]) {
			serverAnswers(error);
			const attempt = await login('192.0.2.2');
			expect(attempt.status).toBe(error === undefined ? 'signed-in' : 'failed');
			expect(attempt).not.toHaveProperty('form.retryAfterSeconds');
			// The attempt is taken back after the answer.
			await vi.waitFor(async () => {
				const limiter = env.LOGIN_LIMITS.getByName(loginLimitKey('192.0.2.2'));
				expect(await limiter.begin()).toBe(0);
				await limiter.forgive();
			});
		}
	});

	it('signs in, and reports connection errors, when the attempt cannot be taken back', async () => {
		breakForgive('192.0.2.3');
		serverAnswers();
		expect(await login('192.0.2.3')).toEqual({ status: 'signed-in', server: 1 });
		serverAnswers(unreachable);
		expect(await login('192.0.2.3')).toMatchObject({ status: 'failed', form: { driverError: expect.stringContaining('ETIMEDOUT') } });
	});
});
