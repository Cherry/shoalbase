/** Failed logins allowed per client within the window, which starts with the first of them. */
export const MAX_FAILED_LOGINS = 20;
export const LOGIN_WINDOW_MS = 900000;

/** Who a login attempt counts against: the IPv4 address, or the /64 network of an IPv6 address, since one client has all of that. */
export function loginLimitKey(address: string | null): string {
	if (address === null) {
		return 'unknown';
	}
	if (!address.includes(':')) {
		return address;
	}
	const [head, tail = []] = address.split('::').map(part => part.split(':').filter(group => group !== ''));
	const zeros = Array.from({ length: 8 - head.length - tail.length }, () => '0');
	const network = [...head, ...zeros, ...tail].slice(0, 4);
	return `${network.map(group => Number.parseInt(group, 16).toString(16)).join(':')}::/64`;
}

export function loginLimitMessage(seconds: number): string {
	const minutes = Math.ceil(seconds / 60);
	return `Too many failed logins from your network. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}
