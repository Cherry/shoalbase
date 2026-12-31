// Counts the failed logins of one client; src/server/login-flow.ts asks it before every attempt.
import { DurableObject } from 'cloudflare:workers';

import { LOGIN_WINDOW_MS, MAX_FAILED_LOGINS } from '~/lib/login-limit';

const WINDOW_KEY = 'window';

interface LoginWindow {
	attempts: number;
	ends: number;
}

export class LoginLimiter extends DurableObject<Env> {
	private currentWindow(): LoginWindow | null {
		const stored = this.ctx.storage.kv.get(WINDOW_KEY) as LoginWindow | undefined;
		return stored === undefined || stored.ends <= Date.now() ? null : stored;
	}

	/** Counts an attempt and returns 0, or returns how many seconds to wait. Counting first stops parallel attempts from slipping through. */
	async begin(): Promise<number> {
		const current = this.currentWindow();
		if (current === null) {
			const ends = Date.now() + LOGIN_WINDOW_MS;
			this.ctx.storage.kv.put(WINDOW_KEY, { attempts: 1, ends });
			await this.ctx.storage.setAlarm(ends);
			return 0;
		}
		if (current.attempts >= MAX_FAILED_LOGINS) {
			return Math.ceil((current.ends - Date.now()) / 1000);
		}
		this.ctx.storage.kv.put(WINDOW_KEY, { ...current, attempts: current.attempts + 1 });
		return 0;
	}

	/** Takes back an attempt that was no wrong guess. Earlier failures stay, so signing in to an own account does not allow more guesses. */
	forgive(): void {
		const current = this.currentWindow();
		if (current !== null) {
			this.ctx.storage.kv.put(WINDOW_KEY, { ...current, attempts: Math.max(0, current.attempts - 1) });
		}
	}

	async alarm(): Promise<void> {
		const current = this.currentWindow();
		if (current === null) {
			await this.ctx.storage.deleteAll();
			return;
		}
		// The alarm came early or a new window has started; without another one the storage would never be deleted.
		await this.ctx.storage.setAlarm(current.ends);
	}
}
