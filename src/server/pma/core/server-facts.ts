// What the Worker remembers about the configured database servers between requests, for facts that only an upgrade of the server changes.

/** An isolate can live for a long time, so an upgraded server is noticed within an hour even if its version did not change. */
const LIFETIME_MS = 3_600_000;

interface Fact {
	until: number;
	value: unknown;
}

const facts = new Map<string, Fact>();

/** Loads a fact once per isolate. It keeps values, not promises: one that belongs to a cancelled request would never settle for the others. */
export async function rememberServerFact<T>(key: string, load: () => Promise<T>): Promise<T> {
	const known = facts.get(key);
	if (known !== undefined && known.until > Date.now()) {
		return known.value as T;
	}
	const value = await load();
	// A failed lookup gives null, which must not outlive its request.
	if (value !== null) {
		facts.set(key, { until: Date.now() + LIFETIME_MS, value });
	}
	return value;
}
