import { describe, expect, it } from 'vitest';

import { bunzip2 as bunzip2Chunks } from './bzip2.ts';
import { DamagedFileError } from './import-errors.ts';
import { md5 } from '../md5.ts';

// Streams made by PHP bzcompress() in the oracle container.
const SMALL = 'QlpoNDFBWSZTWTmXNO8AAA1fgAAQQGQwCDolnwCHI0TAIABIaoyGamNTJk8oADVNGTATAEaD1HCmXdTYrKldGXhmLxmpTnhZKLidnoCSAWD3Ni3kXHeR8K6jc+noIEcEPxdyRThQkDmXNO8=';
const RUNS = 'QlpoOTFBWSZTWY2L1HEAAAGAgYBwAIAACCAAISTT0GaBn0ItDC7kinChIRsXqOI=';
// 5000 lines (114450 bytes) at level 1, which the first run-length stage brings under one 100k block.
const BLOCKS = 'QlpoMTFBWSZTWcvelPkAdB5ZgAAQQAB/4CAAkIBgF1898tGWmW1tNtLRlo1iyyZaywCy1mhpVA2YAbYAY2AMbALGAGzTMFlACmAAmhTAATQpgAJoIqnpVP3pP9VVABNVVT2akf+pVQAUqVUD/e1VSZNPyIVHhCo/YhUf3P8nk9Pp00/E/2fmfqfqdNPTTTTTSSSTqSSYkkkkkkkmpJNl4ssssssuLLLLL1ZZZZZerLLLLLiyyyy8WWUkkkmpJJJiSSSSSSSdWmnppppppppp0yaaaSSSSSSSdSEkxJJJJJJJPkk8SSSSSSSSTqSSYkkkkkkkmpJJJxJJJJJsuLLLLL1ZZZZZerLLLLLiyyyy8WWWWWWX1ZZSYkkkkkkknUkk8SSSSWmmmnTJppppppppppqQkknEkkkkkk+STxJJJJJJJJOpJJiSSSSSSSfVlll4ssssssuLLLLL1ZZZZZerLLLLLiyyyy8SSSSSSTUkkkxJJJJJNNPppp6aaaaaaaadMmWWWWWWWWWXFpZZZerGmmmnTT000000000+mSTEkkkkkkk1JJJOJJJllllxZZZZerLLLLL1YSSSSepJJJJxJJJJJJNSSSTEkkkkkkk6kkniSaaaaaaadMmmmmmmmmWWXq0ssssuLLLLL9WX8EkkkkkkknUkkxJJJJJZZfVlll4ssssssuLLLLL1ZZZZZerLLLLLiywkk4kkkkkkmpJJJiSSU0000+mmnppppppppp8kJJJJJJJJJJJxISSSSSTUkkk+STxJJJJJJJJOpJJiSSSSSSSakkknFllllllxZZZZerLLLLL1ZZZZZcWWWWXiyyywkk1JJJMSSSSSSSTqSU9NNNNNNNNOmTTTTTRJJJJJiQkkkkkknUkk+STxJJJJJJJJOpJJiSSSSSSSakkknEkkkkkk9WWWWXqyyyyy9WWWWWXqSSSScSSSSSSTUkkkxaaaaaaafTTT0000000006ZNNNNNNNNNNPTJppppppp006aemmmmkkkknUkkxJJJJJJJNSbLLxZZZZZZcWWWWXqyyyyy9WWWWWXFllll4spJJJJNSSSTEkkkkkkl9NNPTTTTTTTTTpk000000000yZNNNNNNNJJPkk8SSSSSSSSTqSSYkkkkkkkmpJJJxJJJJJZcWWWWXqyyyyy9WWWWWXFllll4ssssssvqywkxJJJJJJJOpJJ4kkklNNNNOmTTTTTTTTTTR4niSSSSSSSdSSTEkkkllll9WWWXiyyyyyy4ssssvVlllll6sssssuLCSSTiSSSSSSakkkmJJTTTTTT6aaemmmmmmmmnTJpk/U0000000yf5Pp9Pp9Pp9Ppp06dOnTp06dOnTp06dOnTp06dOnTp06dOn06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnT09PT0/E+mmmmmmjqSSYkkkkkkkmpJJJxJZZZZZcWWWWXqyyyyy9WWWWWXFllll4sssssJNSSSTEkkkkkkk6kknk000000006ZNNPxNNNEkkknqepqampqakkkqMkssssssssJlllllllllhMsssssssssJljTTTTTTTVLTTpppppllhMsssssssssJlllllllllhMsssssssssJlllllllllhPkvkur8XV1dXV1dWX6sv4ssssskkknUkkxJJJJJJJNSTLLxZZZZZZcWWWWXqyyyyy9WWWWWXFllll4sskkkkmpJJJiSSSSSSSfiyy/iy6ssssssv1cXFxfRqampJJKjJJJJJJJJJCZZZZZZZZZYTLLLLLLLLLCZZZZZZZZZYTLLLLLLLLLCZZZfqyyyyywmWWWWWWWWWEyyyyyyyyywmWWWWWWWWWE+L5Lq+rq6urq6urJpk0000000006aemkkkkkkknUkkxJJJJJJJNSSSTiSSSSSSepJJJL1ZZZZZerLLLLLiyyyy8WWWWWWX1ZZZfF1ZZZZZZfi4uLi4vq+r6sssJlllllllllhMsssssssssJlllllllllhMsssssssssJlllllllllhMsssssssssJllll+rLLLLCZZZZZZZZZYTLLLLLLLLLCfF8XV/FxdXV1dXV1Zfq0sssssaaZNNMmmmmmmmmmnRJ4kkkkkkkknUkkxJJJZZZZfVlll4ssssssuLLLLL1ZZZZZerLLLLLiyyy6vFllllll9XFxcXFxfV9WWWEyyyyyyyyywmWWWWWWWWWEyyyyyyyyywmWWWWWWWWWEyyyyyyyyywmWWWWWWWWWEyyyyyyyyywmWWWWX6ssssJlllllllllhPi+Lq9XxdXV1dXV1afTTT0000000006ZNNNNNNMmmmmTTTTTTTTTTpp6aaaaaaaafTTTEkkkkkkk1JJJOJJJJNllxZZZZerLLLqy9WWWWWXFxcXFxcXF9WWWEyyyyyyyyywmWWWWWWWWWEyyyyyyyyywmWWWWWWWWWEyyyyyyyyywmWWWWWWWWWEyyyyyyyyywmWWWWWWWWWEyyyyyy/VllhPF8XV6urxdXV1dXVl9WWWXxZZY0000+mmnppppppppp0yaaaaaZNNNNMmmmmmmmmmnTT000000000dSSTEkkkkkkk1JJJOJLLLqyy4ssssvVxcXFxcXFl+LLCZZZZZZZZZYTLLLLLLLLLCZZZZZZZZZYTLLLLLLLLLCZZZZZZZZZYTLLLLLLLLLCZZZZZZZZZYTLLLLLLLLLCZZZZZZZZZYTxfF1erq6vV1dXV1YepJJJJxJJJJJJNSSSTJppppppp9NNPTTTTTTTTTpk0000yaaaaaZNNNNNNNNNOmnpppppllll+LLL4sssurLLL6sssvFxcXFxcXFll+rCZZZZZZZZZYTLLLLLLLLLCZZZZZZZZZYTLLLLLLLLLCZZZZZZZZZYTLLLLLLLLLCZZZZZZZZZYTLLLLLLLLLCZZZZZZZZZYTxeLq9XV1dXF1dXVl6sssssvVlllllxZZZZeLLLLLLL6pJJMSSSSSSSTqSSeJJLTTTTTTpk000yaaaaaaZNNNNNNNNNOmnppll1ZZZZfiyy+Li4uLi4uGmnTFXpppppppppqlpppppppppkWnpppppJJJJ8IMkmJJJJJJJJ0QZJJOJJJJJJJogySSS9WWWWWXJTLLLLLiyyyy9lMsssssvqyyy8lMssssssvxZZfJT4vi6urq6urq+rq6svFllllllxZZZZerLLLLL1ZZZZZcWWEknEkkkkkk1JJJMSSSmmmmn0009NNNNNNNNOmTTTJpppppppk000flJJJJJPkk8TU1NTU1NTUp009UtNNNNNNNNNUtNNNNNNNNMi09NNNNNNNNORaemmmmmmmmnItPTTTTTTTTTkWnpppppppppyLT0000000005Fp6aaaaaaaaci09NNNNNNNNORfoUSV4QqP2IVH/CFR+xCo/8XckU4UJDL3pT5A==';

// 700000 times "x" at level 1, made by bzip2 1.0.8.
const LONG = 'QlpoMTFBWSZTWVvdS9cABV6ggIIAAEAACCAAMMwFKacaKkmxFSTxdyRThQkFvdS9cA==';

// "ab" 100000 and 150000 times in one block of level 9.
const PAIRS = ['QlpoOTFBWSZTWaNZMdkAw0+BADAAIAAwgCkYElBYElBcXckU4UJCjWTHZA==', 'QlpoOTFBWSZTWdPYB28BJPeBADAAIAAwgCkYKqIjBVREcXckU4UJDT2AdvA='];

const bytes = (base64: string): Uint8Array => Uint8Array.from(Buffer.from(base64, 'base64'));

async function bunzip2(data: Uint8Array, size = 1000): Promise<Uint8Array> {
	const chunks = async function *(): AsyncGenerator<Uint8Array> {
		for (let offset = 0; offset < data.length; offset += size) {
			yield data.subarray(offset, offset + size);
		}
	};
	return Buffer.concat(await Array.fromAsync(bunzip2Chunks(chunks())));
}
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

describe('bunzip2', () => {
	it('decodes a small stream', async () => {
		expect(text(await bunzip2(bytes(SMALL)))).toBe('CREATE TABLE wf_exp_imp (id int);\nINSERT INTO wf_exp_imp VALUES (1), (2);\n');
	});

	it('expands long runs of one byte', async () => {
		expect(text(await bunzip2(bytes(RUNS)))).toBe(`${'x'.repeat(1000)}yz`);
		expect(text(await bunzip2(bytes(LONG)))).toBe('x'.repeat(700000));
	});

	it('decodes the streams that parallel compressors write one after another', async () => {
		const joined = Buffer.concat([bytes(SMALL), bytes(RUNS), bytes(SMALL)]);
		const small = text(await bunzip2(bytes(SMALL)));
		for (const size of [1, 17, 1000]) {
			expect(text(await bunzip2(joined, size))).toBe(`${small}${'x'.repeat(1000)}yz${small}`);
		}
	});

	it.each(['\0'.repeat(20), 'B', 'BZh0', 'other data'])('ignores %j after the last stream', async (rest) => {
		const small = text(await bunzip2(bytes(SMALL)));
		expect(text(await bunzip2(Buffer.concat([bytes(SMALL), Buffer.from(rest)])))).toBe(small);
	});

	it('decodes a full block', async () => {
		const result = text(await bunzip2(bytes(BLOCKS)));
		expect(result.length).toBe(114450);
		expect(md5(result)).toBe('0d57468b05292d6e282e7942c8dc4798');
	});

	it('reports a block that is cut off or damaged', async () => {
		const blocks = bytes(BLOCKS);
		await expect(bunzip2(blocks.subarray(0, -100))).rejects.toThrow(DamagedFileError);
		const damaged = Uint8Array.from(blocks);
		damaged[4] ^= 0xFF;
		await expect(bunzip2(damaged)).rejects.toThrow(DamagedFileError);
		// Bits 137 to 152 are the symbol map of the first block; with none set the block cannot hold any byte.
		const empty = bytes(RUNS);
		for (let bit = 137; bit < 153; bit++) {
			empty[bit >>> 3] &= ~(0x80 >>> (bit & 7));
		}
		await expect(bunzip2(empty)).rejects.toThrow(DamagedFileError);
		await expect(bunzip2(new TextEncoder().encode('BZh0'))).rejects.toThrow(DamagedFileError);
		await expect(bunzip2(new TextEncoder().encode('nope'))).rejects.toThrow(DamagedFileError);
	});

	it.each(PAIRS)('reports a block that is larger than the stream allows: %s', async (fixture) => {
		const stream = bytes(fixture);
		const pairs = text(await bunzip2(stream));
		expect(pairs.replaceAll('ab', '')).toBe('');
		stream[3] = 0x31;
		await expect(bunzip2(stream)).rejects.toThrow(DamagedFileError);
	});

	it('never returns wrong data for a stream with any single bit flipped', async () => {
		for (const fixture of [SMALL, RUNS]) {
			const original = bytes(fixture);
			const expected = text(await bunzip2(original));
			for (let bit = 0; bit < original.length * 8; bit++) {
				const damaged = Uint8Array.from(original);
				damaged[bit >>> 3] ^= 1 << (bit & 7);
				const result = await bunzip2(damaged).then(text).catch((error: unknown) => error);
				if (result !== expected) {
					expect(result).toBeInstanceOf(DamagedFileError);
				}
			}
		}
	});
});
