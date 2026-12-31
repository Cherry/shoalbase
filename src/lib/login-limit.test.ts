import { describe, expect, it } from 'vitest';

import { loginLimitKey, loginLimitMessage } from './login-limit.ts';

describe('loginLimitKey', () => {
	it.each([
		['203.0.113.7', '203.0.113.7'],
		['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
		['2001:0DB8:1:2::9', '2001:db8:1:2::/64'],
		['2001:db8::9', '2001:db8:0:0::/64'],
		['::1', '0:0:0:0::/64'],
		['::2:3:4:5:6:7:8', '0:2:3:4::/64'],
		['fe80::', 'fe80:0:0:0::/64'],
		[null, 'unknown'],
	])('counts %s as %s', (address, key) => {
		expect(loginLimitKey(address)).toBe(key);
	});
});

describe('loginLimitMessage', () => {
	it('rounds up to whole minutes', () => {
		expect(loginLimitMessage(61)).toContain('in 2 minutes.');
		expect(loginLimitMessage(5)).toContain('in 1 minute.');
	});
});
