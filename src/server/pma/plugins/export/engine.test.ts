// @vitest-environment node
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { ExportOutput } from './engine.ts';
import { SingleFileStream } from '../../../../lib/pma/export-import/compress.ts';

/** An export big enough to be streamed, whose download nobody reads yet. */
function bigExport(holdsLocks: boolean): { out: ExportOutput; file: SingleFileStream; } {
	const file = new SingleFileStream(false);
	const out = new ExportOutput(false, true, false, () => file);
	out.holdsLocks = holdsLocks;
	out.write('x'.repeat(3_000_000));
	return { out, file };
}

describe('ExportOutput', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('gives up on a download that stands still while tables are locked', async () => {
		const { out } = bigExport(true);
		const drained = expect(out.drain()).rejects.toThrow('stood still');
		await vi.advanceTimersByTimeAsync(60000);
		await drained;
	});

	it('waits for a paused download when nothing is locked', async () => {
		const { out, file } = bigExport(false);
		const drained = out.drain();
		await vi.advanceTimersByTimeAsync(600000);
		const { value } = await file.readable.getReader().read();
		expect(value).toHaveLength(3_000_000);
		await drained;
	});

	it('goes on after a slow part of a locked export', async () => {
		const { out, file } = bigExport(true);
		const drained = out.drain();
		await vi.advanceTimersByTimeAsync(59000);
		await file.readable.getReader().read();
		await drained;
		await vi.advanceTimersByTimeAsync(60000);
	});
});
