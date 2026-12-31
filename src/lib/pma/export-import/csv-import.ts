// The character state machine of Plugins\Import\ImportCsv::doImport().

/** The longest row that is kept while its end has not been found, such as after a quote that is never closed. */
const ROW_LIMIT = 4_194_304;

export interface CsvOptions {
	/** Column separator, after strtr() of \n, \t and \r; may be several characters. */
	terminated: string;
	enclosed: string;
	escaped: string;
	/** One character, or 'auto' for \n, \r or \r\n. */
	newLine: string;
	/** $max_lines_constraint, or 0 to read every line. */
	maxLinesConstraint: number;
}

/** The values of one line; an unenclosed NULL is null. */
type CsvRow = (string | null)[];

/** ImportCsv's strtr() of the escape sequences users type into the form. */
export function unescapeCsvOption(value: string): string {
	return value.replaceAll(/\\[ntr]/g, sequence => ({ '\\n': '\n', '\\t': '\t', '\\r': '\r' })[sequence] as string);
}

/** ImportCsv::buildErrorsForParams(): the label of the first unusable option, or null. */
export function invalidCsvOption(options: Omit<CsvOptions, 'maxLinesConstraint'>): string | null {
	if (options.terminated === '') {
		return 'Columns terminated with';
	}
	const length = (value: string): number => [...value].length;
	if (length(options.enclosed) > 1) {
		return 'Columns enclosed with';
	}
	if (length(options.escaped) > 1) {
		return 'Columns escaped with';
	}
	if (length(options.newLine) !== 1 && options.newLine !== 'auto') {
		return 'Lines terminated with';
	}
	return null;
}

/** Splits CSV text into rows exactly as ImportCsv does, including its odd corners, from chunks of any size. */
export class CsvReader {
	/** What is left of the text, as characters. */
	private chars: string[] = [];
	private line = 1;
	private wantedLength = 0;
	/** Set when no more text is needed. */
	done = false;
	/** "Invalid format of CSV input on line %d.": the line where splitting got stuck. */
	formatErrorLine: number | null = null;

	constructor(private readonly options: CsvOptions) {}

	/** Reads rows up to the end of the text, or up to where more text could change them. */
	private parse(last: boolean): CsvRow[] {
		const { terminated, enclosed, escaped, newLine, maxLinesConstraint } = this.options;
		const { chars } = this;
		const auto = newLine === 'auto';
		const terminatedLength = [...terminated].length;
		const terminatedFirst = terminated[0];
		const rows: CsvRow[] = [];
		// A line end or a separator may continue in the next chunk.
		const safeEnd = last ? Infinity : chars.length - terminatedLength - 1;
		let base = 0;
		const at = (index: number): string => chars[base + index] ?? '';
		const isLineEnd = (ch: string): boolean => ch === newLine || (auto && (ch === '\r' || ch === '\n'));
		let len = chars.length;
		let i = 0;
		let lastI = -1;
		let lastLen: number | null = null;
		let values: CsvRow = [];
		let csvFinish = false;
		// readCsvTerminatedString(): a multi-character separator is compared as a whole.
		const read = (): string => {
			let ch = at(i);
			if (terminatedLength > 1 && ch === terminatedFirst) {
				for (let offset = 1; offset < terminatedLength; offset++) {
					ch += at(i + offset);
				}
				i += terminatedLength - 1;
			}
			return ch;
		};
		// Going back to $fallbacki only moves past a separator's first character.
		const fallback = (index: number): void => {
			i = index;
			if (terminatedLength > 1 && at(i) === terminatedFirst) {
				i += terminatedLength - 1;
			}
		};
		let ch: string;
		let first = true;
		let stopped = false;
		// Each pass of the chunk loop re-reads the current character, so a pass that stopped without progress trips the guard below.
		while ((first || i < len) && !stopped) {
			first = false;
			ch = read();
			while (i < len) {
				if (lastI === i && lastLen === len) {
					stopped = true;
					if (last) {
						this.formatErrorLine = this.line;
					}
					break;
				}
				lastI = i;
				lastLen = len;
				if (!csvFinish) {
					if (ch === terminated) {
						if (i === len - 1) {
							break;
						}
						values.push('');
						i++;
						ch = read();
						continue;
					}
					const fallbackI = i;
					let needEnd = false;
					if (ch === enclosed) {
						if (i === len - 1) {
							break;
						}
						needEnd = true;
						i++;
						ch = read();
					}
					let fail = false;
					// Adding characters to a string one by one would keep an object for each of them in memory.
					const content: string[] = [];
					while ((needEnd && (ch !== enclosed || enclosed === escaped)) || (!needEnd && !(ch === terminated || isLineEnd(ch)))) {
						// A separator read past the end leaves PHP spinning until its time limit; this stops with the format error instead.
						if (i >= len) {
							fail = true;
							break;
						}
						if (ch === escaped) {
							if (i === len - 1) {
								fail = true;
								break;
							}
							i++;
							ch = read();
							if (enclosed === escaped && (ch === terminated || isLineEnd(ch))) {
								break;
							}
						}
						content.push(ch);
						if (i === len - 1) {
							// In the last part, the last character is the end of the data; in the others, the row is read again later.
							break;
						}
						i++;
						ch = read();
					}
					if (fail) {
						fallback(fallbackI);
						break;
					}
					const text = content.join('');
					const value = !needEnd && text === 'NULL' ? null : text;
					if (needEnd && ch === enclosed) {
						if (i === len - 1) {
							ch = '';
						} else {
							i++;
							ch = read();
						}
					}
					if (isLineEnd(ch) || i === len - 1) {
						csvFinish = true;
					}
					if (ch === terminated) {
						if (i === len - 1) {
							fallback(fallbackI);
							break;
						}
						i++;
						ch = read();
					}
					values.push(value);
				}
				if (!csvFinish && !isLineEnd(ch)) {
					continue;
				}
				if (auto && ch === '\r' && at(i + 1) === '\n') {
					i++;
				}
				if (!csvFinish) {
					values.push('');
				}
				if (base + i >= safeEnd) {
					stopped = true;
					break;
				}
				rows.push(values);
				this.line++;
				csvFinish = false;
				values = [];
				base += i + 1;
				len = chars.length - base;
				i = 0;
				lastI = -1;
				ch = read();
				if (maxLinesConstraint > 0 && this.line === maxLinesConstraint) {
					stopped = true;
					this.done = true;
					break;
				}
			}
		}
		this.chars = chars.slice(base);
		return rows;
	}

	/** Adds text and returns the rows that are complete. */
	read(text: string): CsvRow[] {
		for (const char of text) {
			this.chars.push(char);
		}
		// Waiting until the text has doubled keeps one very long row from being searched again for every chunk.
		if (this.chars.length < this.wantedLength) {
			return [];
		}
		const rows = this.parse(false);
		this.wantedLength = this.chars.length * 2;
		if (this.chars.length > ROW_LIMIT) {
			this.formatErrorLine = this.line;
			this.done = true;
		}
		return rows;
	}

	/** The rows that are left at the end of the file. */
	end(): CsvRow[] {
		const { newLine } = this.options;
		const last = this.chars.at(-1);
		this.done = true;
		if (last === undefined) {
			return [];
		}
		if (newLine === 'auto' && last !== '\r' && last !== '\n') {
			this.chars.push('\n');
		} else if (newLine !== 'auto' && last !== newLine) {
			this.chars.push(newLine);
		}
		return this.parse(true);
	}
}
