// LoginLimiter in workerd: counting, refunds and the end of the window.
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { LOGIN_WINDOW_MS, MAX_FAILED_LOGINS } from '~/lib/login-limit';

// Far enough ahead of the real clock that the runtime never fires an alarm on its own.
const T0 = Date.UTC(2100, 0, 1, 12, 0, 0);

let objects = 0;
const freshLimiter = () => {
	objects += 1;
	return env.LOGIN_LIMITS.getByName(`login-limiter-test-${objects}`);
};

describe('LoginLimiter', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(T0);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('lets only the allowed number of parallel attempts through', async () => {
		const limiter = freshLimiter();
		const waits = await Promise.all(Array.from({ length: MAX_FAILED_LOGINS + 5 }, () => limiter.begin()));
		expect(waits.filter(wait => wait === 0)).toHaveLength(MAX_FAILED_LOGINS);
		expect(waits.filter(wait => wait === LOGIN_WINDOW_MS / 1000)).toHaveLength(5);
	});

	it('does not count successful logins, but keeps the failures before them', async () => {
		const limiter = freshLimiter();
		for (let attempt = 1; attempt < MAX_FAILED_LOGINS; attempt++) {
			await limiter.begin();
		}
		for (let login = 0; login < 5; login++) {
			expect(await limiter.begin()).toBe(0);
			await limiter.forgive();
		}
		expect(await limiter.begin()).toBe(0);
		expect(await limiter.begin()).toBeGreaterThan(0);
	});

	it('tries again later when the alarm comes before the window ends', async () => {
		const limiter = freshLimiter();
		await limiter.begin();
		vi.setSystemTime(T0 + LOGIN_WINDOW_MS - 5);
		expect(await runDurableObjectAlarm(limiter)).toBe(true);
		expect(await runInDurableObject(limiter, (_instance, state) => state.storage.getAlarm())).toBe(T0 + LOGIN_WINDOW_MS);
	});

	it('starts over when the window ends, and then deletes its storage', async () => {
		const limiter = freshLimiter();
		await Promise.all(Array.from({ length: MAX_FAILED_LOGINS }, () => limiter.begin()));
		vi.setSystemTime(T0 + LOGIN_WINDOW_MS - 1000);
		expect(await limiter.begin()).toBe(1);
		vi.setSystemTime(T0 + LOGIN_WINDOW_MS);
		await limiter.forgive();
		expect(await limiter.begin()).toBe(0);
		vi.setSystemTime(T0 + (LOGIN_WINDOW_MS * 2));
		expect(await runDurableObjectAlarm(limiter)).toBe(true);
		expect(await runInDurableObject(limiter, (_instance, state) => [...state.storage.kv.list()])).toEqual([]);
	});
});
