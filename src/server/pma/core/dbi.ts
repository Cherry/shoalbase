// Port of PhpMyAdmin\DatabaseInterface over the request's mysql2 connection, with mysqli's view of results:
// every value is a string or null, and binary-charset values are byte strings (one char per byte, decode with latin1).
import { type DbiValue, decodeValue, toFieldMetadata } from './field-values.ts';
import { getIndexesFromDbi } from './index.ts';
import { RowStream, type StreamingConnection } from './row-stream.ts';
import { rememberServerFact } from './server-facts.ts';
import {
	type DbiRow,
	escapeMysqlLikeString,
	escapeString,
	formatError,
	getCollateForIS,
	getColumnsSql,
	getISCompatForGetTablesFull,
	getInformationSchemaColumnsFullRequest,
	getInformationSchemaDataForCreateRequest,
	getInformationSchemaDataForGranteeRequest,
	getInformationSchemaDatabasesFullRequest,
	getSqlForTablesFull,
	getTableCondition,
	getTableIndexesSql,
	parseServerVersion,
	setNoBackslashEscapes,
	usortComparison,
} from '../../../lib/pma/dbi-sql.ts';
import { phpCompareStrings, strnatcasecmp } from '../../../lib/pma/php-compare.ts';
import { type UserPrivileges, analyseShowGrants, unrestrictedPrivileges } from '../../../lib/pma/user-privileges.ts';
import { backquote } from '../../../lib/twig/sanitize.ts';
import { Context } from '../../../sql-parser/index.ts';

import type { PmaConfig } from '../../../lib/pma/config.ts';
import type { FieldMetadata } from '../../../lib/pma/field-metadata.ts';
import type { Connection, FieldPacket, ResultSetHeader } from 'mysql2/promise';

export type { DbiRow } from '../../../lib/pma/dbi-sql.ts';
export type { DbiValue } from './field-values.ts';

export const FETCH_ASSOC = 'ASSOC';
export const FETCH_NUM = 'NUM';

export const GETVAR_SESSION = 1;
export const GETVAR_GLOBAL = 2;

/** mysqli's errno and error after a failed statement. */
export interface DbiError {
	errno: number;
	message: string;
}

/** Thrown by query() where upstream calls Generator::mysqlDie(); the caller renders the error page. */
export class DbiQueryError extends Error {
	constructor(readonly error: DbiError, readonly formatted: string, readonly query: string) {
		super(formatted);
		this.name = 'DbiQueryError';
	}
}

const SERVER_STATUS_NO_BACKSLASH_ESCAPES = 512;

const READ_ONLY = /^\s*(?:SELECT|SHOW)\b/i;
const USE = /^\s*USE\b/i;
/** Lookups whose answer only another statement can change; status, processes and warnings are different every time. */
const METADATA = /^(?:SHOW +(?:FULL |SESSION )?(?:COLUMNS|INDEXES|TABLES|CREATE TABLE|VARIABLES)\b|SELECT @@\w+;?$|(?!.*PROCESSLIST).*INFORMATION_SCHEMA)/is;
/** Lookups that name their database, or do not depend on one, so their answers survive a USE. */
const NAMES_DATABASE = /^SHOW +(?:(?:FULL )?(?:COLUMNS|INDEXES|TABLES) FROM |CREATE TABLE `.*`\.`|SESSION VARIABLES LIKE 'FOREIGN_KEY_CHECKS')|^SELECT (?!.*DATABASE\(\)).*INFORMATION_SCHEMA/is;
const ACCOUNT_CHANGE = /^\s*(?:GRANT|REVOKE|FLUSH|SET\s+(?:DEFAULT\s+)?ROLE|(?:CREATE|ALTER|DROP|RENAME)\s+(?:USER|ROLE))\b/i;
// Keeps a long export, which asks about every table once, from holding on to all of the answers.
const MAX_ANSWERS = 100;
const ER_SPECIFIC_ACCESS_DENIED_ERROR = 1227;
/** How long the session remembers what an account may do, so a grant made elsewhere shows up within a minute. */
const ACCOUNT_FACTS_MS = 60000;

interface AccountFacts {
	until: number;
	facts: Record<string, unknown>;
}

/** Port of Dbal\MysqliResult: a buffered result with a read cursor. */
export class DbiResult {
	private position = 0;

	constructor(private readonly rows: DbiValue[][], private readonly fields: FieldPacket[]) {}

	private assoc(row: DbiValue[]): DbiRow {
		const result: DbiRow = {};
		for (const [index, field] of this.fields.entries()) {
			result[field.name] = row[index];
		}
		return result;
	}

	/** The next row by column name, or null after the last row (PHP's empty array). */
	fetchAssoc(): DbiRow | null {
		const row = this.rows.at(this.position);
		if (row === undefined) {
			return null;
		}
		this.position++;
		return this.assoc(row);
	}

	/** The next row by column index, or null after the last row. */
	fetchRow(): DbiValue[] | null {
		const row = this.rows.at(this.position);
		if (row === undefined) {
			return null;
		}
		this.position++;
		return [...row];
	}

	/** MysqliResult::fetchValue(): a missing row or a NULL value both give false. */
	fetchValue(field: number | string = 0): DbiValue | false {
		const row = typeof field === 'string' ? this.fetchAssoc() : this.fetchRow();
		if (row === null) {
			return false;
		}
		const value = (row as Record<string | number, DbiValue>)[field];
		return value ?? false;
	}

	/** Every row from the start, like fetch_all(MYSQLI_ASSOC). */
	fetchAllAssoc(): DbiRow[] {
		this.position = this.rows.length;
		return this.rows.map(row => this.assoc(row));
	}

	/** Every row from the start by column index, like fetch_all(MYSQLI_NUM). */
	fetchAllRows(): DbiValue[][] {
		this.position = this.rows.length;
		return this.rows;
	}

	fetchAllColumn(): DbiValue[] {
		this.position = this.rows.length;
		return this.rows.map(row => row[0]);
	}

	/** First column as key, second as value. */
	fetchAllKeyPair(): Map<string, DbiValue> {
		this.position = this.rows.length;
		return new Map(this.rows.map(row => [row[0] ?? '', row[1]]));
	}

	numRows(): number {
		return this.rows.length;
	}

	numFields(): number {
		return this.fields.length;
	}

	seek(offset: number): boolean {
		if (offset < 0 || offset >= this.rows.length) {
			return false;
		}
		this.position = offset;
		return true;
	}

	getFieldsMeta(): FieldMetadata[] {
		return this.fields.map(field => toFieldMetadata(field));
	}

	getFieldNames(): string[] {
		return this.fields.map(field => field.name);
	}

	*[Symbol.iterator](): Iterator<DbiRow> {
		for (const row of this.rows) {
			yield this.assoc(row);
		}
	}
}

/** The nested shape fetchResult() builds for a list of key columns. */
export type FetchResultTree<T> = Map<string, FetchResultTree<T> | T> | (FetchResultTree<T> | T)[];

export interface DatabaseInterfaceOptions {
	connect: () => Promise<Connection>;
	config: PmaConfig;
	/** Url::getFromRoute() for links inside formatted errors. */
	routeUrl: (route: string) => string;
	/** Language::getMySQLLocale() for SET lc_messages; English is en_US. */
	mysqlLocale?: string;
	/** SessionCache for the current server: values upstream keeps in $_SESSION['cache'] between requests. */
	sessionCache?: { get(name: string): unknown; set(name: string, value: unknown): void; };
	/** Tells the configured servers apart for what the Worker remembers about them. */
	server?: number;
}

interface QueryOutcome {
	rows: DbiValue[][];
	fields: FieldPacket[];
	affectedRows: number;
	warningCount: number;
}

const mysqlError = (error: unknown): DbiError | null => {
	const candidate = error as { errno?: unknown; sqlMessage?: unknown; };
	if (typeof candidate.errno === 'number' && typeof candidate.sqlMessage === 'string') {
		return { errno: candidate.errno, message: candidate.sqlMessage };
	}
	return null;
};

/** The version in the server's greeting, which mysql2 keeps but its typings leave out. */
function greetedVersion(connection: Connection | undefined): string | undefined {
	const { connection: inner } = (connection ?? {}) as { connection?: { _handshakePacket?: { serverVersion?: string; }; }; };
	return inner?._handshakePacket?.serverVersion;
}

/** DatabaseInterface for one request; the per-session caches upstream keeps (SessionCache) live for the request only. */
export class DatabaseInterface {
	private connection: Connection | undefined;
	private connecting: Promise<Connection> | undefined;
	private ready = false;
	private lastError: DbiError | null = null;
	private cachedAffectedRows = -1;
	private lastWarningCount = 0;
	private versionString = '';
	private versionInt = 0;
	private versionComment = '';
	private mariaDb = false;
	private percona = false;
	private lowerCaseTableNames = '';
	private readonly memo = new Map<string, Promise<unknown>>();
	/** Metadata this request already asked for: pages look up the same table, view and variables several times. */
	private readonly answers = new Map<string, Promise<QueryOutcome | false>>();
	/** MariaDB keeps a failed statement's warning until a lookup is really sent, and would show it after the user's next query. */
	private hasStaleWarning = false;
	/** The connection's default database: null before the first USE, and undefined after a statement that may have changed it. */
	private database: string | null | undefined;
	private readonly tableCache = new Map<string, Map<string, DbiRow>>();
	/** $GLOBALS['collation_connection'] after postConnect(). */
	collationConnection = '';
	/** $GLOBALS['charset_connection'] after postConnect(). */
	charsetConnection = '';

	constructor(private readonly options: DatabaseInterfaceOptions) {}

	private async openAndPostConnect(): Promise<Connection> {
		this.connection = await this.options.connect();
		await this.postConnect();
		this.database = null;
		this.ready = true;
		return this.connection;
	}

	/** The version, comment and name handling of the server, which has to answer only once for each version it greets with. */
	private async serverVersion(): Promise<DbiRow | null> {
		const load = (): Promise<DbiRow | null> => this.fetchSingleRow('SELECT @@version, @@version_comment, @@lower_case_table_names');
		const greeting = greetedVersion(this.connection);
		if (greeting === undefined || this.options.server === undefined) {
			return load();
		}
		return rememberServerFact(`version\n${this.options.server}\n${greeting}`, load);
	}

	/** DatabaseInterface::postConnect(): version detection, connection charset, message locale and SQL parser context. */
	private async postConnect(): Promise<void> {
		const row = await this.serverVersion();
		const version = parseServerVersion(row);
		this.versionString = version.versionString;
		this.versionInt = version.versionInt;
		this.versionComment = version.versionComment;
		this.mariaDb = version.isMariaDb;
		this.percona = version.isPercona;
		// Upstream's `?: ''` also turns '0' into '', so Util::getCollateForIS() adds no COLLATE on case-sensitive servers.
		const lowerCaseNames = row?.['@@lower_case_table_names'] ?? '';
		this.lowerCaseTableNames = lowerCaseNames === '0' ? '' : lowerCaseNames;
		let charset = 'utf8';
		let collation = 'utf8_general_ci';
		if (this.versionInt > 50503) {
			charset = 'utf8mb4';
			collation = 'utf8mb4_general_ci';
		}
		this.collationConnection = collation;
		this.charsetConnection = charset;
		// Config::loadUserPreferences() ends with setConnectionCollation() right after the link is up.
		const preferred = this.supportedCollation(this.options.config.DefaultConnectionCollation || collation);
		const names = `NAMES '${charset}' COLLATE '${collation}'`;
		const locale = `lc_messages = '${this.options.mysqlLocale ?? 'en_US'}'`;
		// One round trip instead of three; a value the server refuses cancels all of them, so then each is sent alone as upstream does.
		if (await this.tryQuery(`SET ${names}, ${locale}, collation_connection = '${escapeString(preferred)}';`) === false) {
			await this.query(`SET ${names};`);
			await this.tryQuery(`SET ${locale};`);
			await this.setCollation(preferred);
		} else {
			this.collationConnection = preferred;
		}
		const timeZone = this.options.config.Server.SessionTimeZone;
		if (timeZone !== '') {
			await this.tryQuery(`SET ${backquote('time_zone')} = '${escapeString(timeZone)}'`);
		}
		Context.loadClosest(`${this.mariaDb ? 'MariaDb' : 'MySql'}${this.versionInt}`);
	}

	private supportedCollation(collation: string): string {
		if (this.charsetConnection === 'utf8' && collation.startsWith('utf8mb4_')) {
			return `utf8_${collation.slice(8)}`;
		}
		return collation;
	}

	private async link(): Promise<Connection> {
		// postConnect() runs its own statements on the fresh link before connect() resolves, so it must not wait for itself.
		if (this.connection === undefined || this.ready) {
			await this.connect();
		}
		return this.connection as Connection;
	}

	/** DatabaseInterface::attachIndexInfoToColumns(): later columns of a multi-column index get a Key too. */
	private async attachIndexInfoToColumns(database: string, table: string, fields: Map<string, DbiRow>): Promise<Map<string, DbiRow>> {
		if (fields.size === 0) {
			return fields;
		}
		const indexes = await getIndexesFromDbi(this, table, database);
		for (const [name, field] of fields) {
			if (![undefined, null, '', '0'].includes(field.Key)) {
				continue;
			}
			for (const index of indexes.values()) {
				const column = index.getColumns().get(name);
				if (column === undefined || Number(column.getSeqInIndex()) <= 1) {
					continue;
				}
				if (index.isUnique()) {
					field.Key = 'UNI';
				} else {
					field.Key = 'MUL';
				}
			}
		}
		return fields;
	}

	/** Keeps the error of a failed statement for getError(); anything else, such as a lost connection, is thrown. */
	private sqlFailure(error: unknown): false {
		const sqlError = mysqlError(error);
		if (sqlError === null) {
			throw error;
		}
		this.lastError = sqlError;
		this.hasStaleWarning = true;
		return false;
	}

	/** Drops what a statement may have changed; called right before it is sent, so earlier answers stay in connection order. */
	private noteStatement(sql: string): void {
		if (READ_ONLY.test(sql)) {
			return;
		}
		if (USE.test(sql)) {
			for (const question of this.answers.keys()) {
				if (!NAMES_DATABASE.test(question)) {
					this.answers.delete(question);
				}
			}
		} else {
			this.answers.clear();
		}
		this.database = undefined;
		if (ACCOUNT_CHANGE.test(sql)) {
			this.options.sessionCache?.set('account', undefined);
		}
	}

	private async run(sql: string): Promise<QueryOutcome | false> {
		const connection = await this.link();
		this.noteStatement(sql);
		try {
			const [result, fields] = await connection.query({ sql, rowsAsArray: true, typeCast: false });
			this.lastError = null;
			return this.outcome(result, fields);
		} catch (error) {
			return this.sqlFailure(error);
		}
	}

	/** tryQuery() for the fetch helpers, which sends a metadata lookup only once until another statement may have changed the answer. */
	private async lookUp(sql: string): Promise<DbiResult | false> {
		if (!METADATA.test(sql)) {
			return this.tryQuery(sql, false);
		}
		await this.link();
		if (this.answers.size >= MAX_ANSWERS) {
			this.answers.clear();
		}
		if (this.hasStaleWarning) {
			this.answers.delete(sql);
			this.hasStaleWarning = false;
		}
		let answer = this.answers.get(sql);
		if (answer === undefined) {
			answer = this.run(sql);
			this.answers.set(sql, answer);
		}
		const outcome = await answer;
		if (outcome === false) {
			this.answers.delete(sql);
			return false;
		}
		this.lastError = null;
		this.lastWarningCount = outcome.warningCount;
		return new DbiResult(outcome.rows, outcome.fields);
	}

	private outcome(result: unknown, fields: unknown): QueryOutcome {
		let rows = result;
		let columns = fields;
		// A CALL returns several result sets; mysqli's query() only reads the first one.
		if (Array.isArray(fields) && Array.isArray(fields[0])) {
			rows = (result as unknown[])[0];
			columns = fields[0];
		}
		if (!Array.isArray(rows)) {
			const header = rows as ResultSetHeader;
			// Every OK packet carries the flag, so postConnect()'s SET NAMES reports it before any value is escaped.
			setNoBackslashEscapes((header.serverStatus & SERVER_STATUS_NO_BACKSLASH_ESCAPES) !== 0);
			return { rows: [], fields: [], affectedRows: header.affectedRows, warningCount: header.warningStatus };
		}
		const fieldList = (columns ?? []) as FieldPacket[];
		const decoded = (rows as (Buffer | string | null)[][]).map(row => row.map((value, index) => decodeValue(value, fieldList[index])));
		// mysqli reports the row count of a buffered SELECT as its affected rows.
		return { rows: decoded, fields: fieldList, affectedRows: decoded.length, warningCount: 0 };
	}

	private fetchList(result: DbiResult | false, value: string | number | null): unknown[] {
		if (result === false) {
			return [];
		}
		// No nested array when the result has a single column.
		if (result.numFields() === 1) {
			return result.fetchAllColumn();
		}
		return result.fetchAllAssoc().map(row => (value === null ? row : row[value] ?? null));
	}

	// A null key level appends to a list ($a[] = ...), any other level keys a Map by that column.
	private fetchTree(result: DbiResult | false, keys: (string | number | null)[], value: string | number | null): unknown {
		type Node = unknown[] | Map<string, unknown>;
		const createNode = (key: string | number | null | undefined): Node => (key === null ? [] : new Map());
		const root = createNode(keys[0]);
		if (result === false) {
			return root;
		}
		for (let row = result.fetchAssoc(); row !== null; row = result.fetchAssoc()) {
			const leaf = value === null ? row : row[value] ?? null;
			let target = root;
			for (const [index, key] of keys.entries()) {
				const isLast = index === keys.length - 1;
				if (Array.isArray(target)) {
					const child = isLast ? leaf : createNode(keys[index + 1]);
					target.push(child);
					target = child as Node;
				} else {
					const name = row[key as string] ?? '';
					if (isLast) {
						target.set(name, leaf);
					} else if (!target.has(name)) {
						target.set(name, createNode(keys[index + 1]));
					}
					target = target.get(name) as Node;
				}
			}
		}
		return root;
	}

	private remember<T>(key: string, compute: () => Promise<T>): Promise<T> {
		let pending = this.memo.get(key) as Promise<T> | undefined;
		if (pending === undefined) {
			pending = compute();
			this.memo.set(key, pending);
		}
		return pending;
	}

	private accountFacts(): AccountFacts {
		const stored = this.options.sessionCache?.get('account') as AccountFacts | undefined;
		if (stored !== undefined && stored.until > Date.now()) {
			return stored;
		}
		return { until: Date.now() + ACCOUNT_FACTS_MS, facts: {} };
	}

	private storeAccountFact(key: string, value: unknown): void {
		// Read again, because computing one fact can store others.
		const current = this.accountFacts();
		this.options.sessionCache?.set('account', { ...current, facts: { ...current.facts, [key]: value } });
	}

	private async hasPrivilegeRow(buildQuery: (user: string, host: string, collation: string) => string): Promise<boolean> {
		const collation = await this.getServerCollation();
		const [user = '', host = ''] = await this.getCurrentUserAndHost();
		const result = await this.tryQuery(buildQuery(user, host, collation));
		if (result !== false && result.numRows() > 0) {
			return true;
		}
		for (const [role = '', roleHost = ''] of await this.getCurrentRolesAndHost()) {
			const roleResult = await this.tryQuery(buildQuery(role, roleHost, collation));
			if (roleResult !== false && roleResult.numRows() > 0) {
				return true;
			}
		}
		return false;
	}

	private sortByKey(tables: Map<string, DbiRow>, sortOrder: string): Map<string, DbiRow> {
		const sorted = [...tables].toSorted(([left], [right]) => strnatcasecmp(left, right));
		return new Map(sortOrder === 'DESC' ? sorted.toReversed() : sorted);
	}

	private async getTableStatusFallback(database: string, table: string | string[], tblIsGroup: boolean, tableType: string | null, sortBy: string, sortOrder: string, count: number | boolean, offset: number): Promise<Map<string, DbiRow>> {
		let sql = `SHOW TABLE STATUS FROM ${backquote(database)}`;
		const hasTable = Array.isArray(table) ? table.length > 0 : table !== '';
		if (hasTable || tblIsGroup || tableType) {
			sql += ' WHERE';
			if (hasTable || tblIsGroup) {
				if (Array.isArray(table)) {
					sql += ` \`Name\` IN ('${table.map(name => escapeString(name)).join('\', \'')}')`;
				} else {
					sql += ` \`Name\` LIKE '${escapeMysqlLikeString(table)}%'`;
				}
				if (tableType) {
					sql += ' AND';
				}
			}
			if (tableType === 'view') {
				sql += ' `Comment` = \'VIEW\'';
			} else if (tableType === 'table') {
				sql += ' `Comment` != \'VIEW\'';
			}
		}
		let tables = await this.fetchResult(sql, 'Name');
		if (sortBy === 'Name' && this.options.config.NaturalOrder) {
			tables = this.sortByKey(tables, sortOrder);
		} else {
			const sortValue = (row: DbiRow): string => {
				if (sortBy === 'Data_length') {
					return String(Number(row.Data_length) + Number(row.Index_length));
				}
				return (row[sortBy] ?? '').toLowerCase();
			};
			// array_multisort() applies the direction to the sort values only; ties compare the rows, so their names, ascending.
			const direction = sortOrder === 'DESC' ? -1 : 1;
			tables = new Map([...tables].toSorted(([leftName, left], [rightName, right]) => (direction * phpCompareStrings(sortValue(left), sortValue(right))) || phpCompareStrings(leftName, rightName)));
		}
		if (count) {
			tables = new Map([...tables].slice(offset, offset + Number(count)));
		}
		return getISCompatForGetTablesFull(tables, database);
	}

	/** Query\Cache::cacheTableData(), so later table lookups can skip SHOW TABLE STATUS. */
	private cacheTableData(database: string, tables: Map<string, DbiRow>): void {
		const cached = this.tableCache.get(database) ?? new Map<string, DbiRow>();
		for (const [name, row] of tables) {
			cached.set(name, row);
		}
		this.tableCache.set(database, cached);
	}

	/** DatabaseInterface::setCollation(); a failure keeps the previous collation, where upstream also raises a warning. */
	async setCollation(collation: string): Promise<void> {
		const applied = this.supportedCollation(collation);
		const result = await this.tryQuery(`SET collation_connection = '${escapeString(applied)}';`);
		if (result !== false) {
			this.collationConnection = applied;
		}
	}

	/** DatabaseInterface::connect(CONNECT_USER): opens the link once and runs postConnect(); connection errors propagate. */
	async connect(): Promise<void> {
		this.connecting ??= this.openAndPostConnect();
		await this.connecting;
	}

	isConnected(): boolean {
		return this.connection !== undefined;
	}

	/** DatabaseInterface::tryQuery(): false on SQL errors, with getError() describing them. */
	async tryQuery(sql: string, cacheAffectedRows = true): Promise<DbiResult | false> {
		const outcome = await this.run(sql);
		if (outcome === false) {
			if (cacheAffectedRows) {
				this.cachedAffectedRows = -1;
			}
			return false;
		}
		this.lastWarningCount = outcome.warningCount;
		if (cacheAffectedRows) {
			this.cachedAffectedRows = outcome.affectedRows;
		}
		return new DbiResult(outcome.rows, outcome.fields);
	}

	/** DatabaseInterface::query(): throws DbiQueryError where upstream would die with the MySQL error page. */
	async query(sql: string, cacheAffectedRows = true): Promise<DbiResult> {
		const result = await this.tryQuery(sql, cacheAffectedRows);
		if (result === false) {
			throw new DbiQueryError(this.lastError as DbiError, this.getError(), sql);
		}
		return result;
	}

	/** tryQuery() for results too big to hold in memory: rows arrive in batches of about `batchSize` bytes. */
	async tryStream(sql: string, batchSize: number): Promise<RowStream | false> {
		// The promise wrapper buffers whole results, so this uses the connection it wraps, which its typings leave out.
		const { connection } = await this.link() as Connection & { connection: StreamingConnection; };
		this.noteStatement(sql);
		const describeError = (error: Error): Error => {
			const sqlError = mysqlError(error);
			if (sqlError === null) {
				return error;
			}
			this.lastError = sqlError;
			return new DbiQueryError(sqlError, this.getError(), sql);
		};
		this.lastError = null;
		try {
			return await RowStream.open(connection, sql, batchSize, describeError);
		} catch (error) {
			if (error instanceof DbiQueryError) {
				return false;
			}
			throw error;
		}
	}

	/** query() for results too big to hold in memory. */
	async stream(sql: string, batchSize: number): Promise<RowStream> {
		const result = await this.tryStream(sql, batchSize);
		if (result === false) {
			throw new DbiQueryError(this.lastError as DbiError, this.getError(), sql);
		}
		return result;
	}

	/** Every result set of one statement, such as a CALL, as tryMultiQuery()/storeResult()/nextResult() walk them; false on error. */
	async tryQueryResultSets(sql: string): Promise<DbiResult[] | false> {
		const connection = await this.link();
		this.noteStatement(sql);
		try {
			const [result, fields] = await connection.query({ sql, rowsAsArray: true, typeCast: false });
			this.lastError = null;
			if (Array.isArray(fields) && Array.isArray(fields[0])) {
				return (result as unknown[]).map((rows, index) => {
					const outcome = this.outcome(rows, fields[index]);
					return new DbiResult(outcome.rows, outcome.fields);
				});
			}
			const outcome = this.outcome(result, fields);
			return [new DbiResult(outcome.rows, outcome.fields)];
		} catch (error) {
			return this.sqlFailure(error);
		}
	}

	/** DatabaseInterface::getError(): the formatted last error, or ''. */
	getError(): string {
		if (this.lastError === null || this.lastError.errno === 0 || this.lastError.message === '') {
			return '';
		}
		return formatError(this.lastError.errno, this.lastError.message, this.options.routeUrl);
	}

	/** mysqli's errno and error of the last statement, or null when it succeeded ($GLOBALS['errno']). */
	getLastError(): DbiError | null {
		return this.lastError;
	}

	/** DatabaseInterface::affectedRows(): the count cached by the last query()/tryQuery(), -1 after an error. */
	affectedRows(): number {
		return this.cachedAffectedRows;
	}

	/** $link->warning_count of the last statement. */
	warningCount(): number {
		return this.lastWarningCount;
	}

	/** DatabaseInterface::insertId() via LAST_INSERT_ID(), which survives BIGINT keys. */
	async insertId(): Promise<number> {
		return Number(await this.fetchValue('SELECT LAST_INSERT_ID();')) || 0;
	}

	/** DatabaseInterface::fetchValue(). */
	async fetchValue(sql: string, field: number | string = 0): Promise<DbiValue | false> {
		const result = await this.lookUp(sql);
		if (result === false) {
			return false;
		}
		return result.fetchValue(field);
	}

	/** DatabaseInterface::fetchSingleRow(): null for an empty result or an error. */
	async fetchSingleRow(sql: string, type?: typeof FETCH_ASSOC): Promise<DbiRow | null>;
	async fetchSingleRow(sql: string, type: typeof FETCH_NUM): Promise<DbiValue[] | null>;
	async fetchSingleRow(sql: string, type: typeof FETCH_ASSOC | typeof FETCH_NUM = FETCH_ASSOC): Promise<DbiRow | DbiValue[] | null> {
		const result = await this.lookUp(sql);
		if (result === false) {
			return null;
		}
		return type === FETCH_NUM ? result.fetchRow() : result.fetchAssoc();
	}

	/**
	 * DatabaseInterface::fetchResult(). Without a key the rows (or the single column) come as a list; with a key column
	 * they are keyed by it in a Map, which keeps PHP's insertion order even for numeric-looking keys.
	 */
	async fetchResult<T = DbiRow>(sql: string, key?: null, value?: string | number | null): Promise<T[]>;
	async fetchResult<T = DbiRow>(sql: string, key: string | number, value?: string | number | null): Promise<Map<string, T>>;
	async fetchResult<T = DbiRow>(sql: string, key: [string, string], value?: string | number | null): Promise<Map<string, Map<string, T>>>;
	async fetchResult<T = DbiRow>(sql: string, key: (string | number | null)[], value?: string | number | null): Promise<FetchResultTree<T>>;
	async fetchResult(sql: string, key: string | number | (string | number | null)[] | null = null, value: string | number | null = null): Promise<unknown> {
		const result = await this.lookUp(sql);
		if (key === null || key === undefined) {
			return this.fetchList(result, value);
		}
		if (Array.isArray(key)) {
			return this.fetchTree(result, key, value);
		}
		const rows = new Map<string, unknown>();
		if (result === false) {
			return rows;
		}
		// An integer key reads rows by position, as upstream switches to FETCH_NUM.
		const next = typeof key === 'number' ? () => result.fetchRow() : () => result.fetchAssoc();
		for (let row = next(); row !== null; row = next()) {
			const record = row as Record<string | number, DbiValue>;
			const name = (Reflect.get(record, key) as DbiValue | undefined) ?? '';
			rows.set(name, value === null ? row : record[value] ?? null);
		}
		return rows;
	}

	/** remember() that also lasts for a while in the session, as upstream's SessionCache does for facts about the account. */
	rememberAccount<T>(key: string, compute: () => Promise<T>): Promise<T> {
		return this.remember(key, async () => {
			const { facts } = this.accountFacts();
			if (Object.hasOwn(facts, key)) {
				return facts[key] as T;
			}
			const value = await compute();
			this.storeAccountFact(key, value);
			return value;
		});
	}

	/** fetchResult() for a status that needs a privilege of its own. An account without it is not asked again on every page. */
	async fetchStatus(sql: string): Promise<DbiRow[]> {
		const key = `denied ${sql}`;
		if (Object.hasOwn(this.accountFacts().facts, key)) {
			return [];
		}
		const rows = await this.fetchResult(sql);
		if (this.lastError?.errno === ER_SPECIFIC_ACCESS_DENIED_ERROR) {
			this.storeAccountFact(key, true);
		}
		return rows;
	}

	/** DatabaseInterface::getVariable(). */
	async getVariable(name: string, type: number = GETVAR_SESSION): Promise<DbiValue | false> {
		let modifier = '';
		if (type === GETVAR_SESSION) {
			modifier = ' SESSION';
		} else if (type === GETVAR_GLOBAL) {
			modifier = ' GLOBAL';
		}
		return this.fetchValue(`SHOW${modifier} VARIABLES LIKE '${name}';`, 1);
	}

	async selectDb(database: string): Promise<boolean> {
		if (database !== '' && database === this.database) {
			this.lastError = null;
			return true;
		}
		let sql = `USE ${backquote(database)}`;
		// mysqli's COM_INIT_DB fails an empty name with ER_NO_DB_ERROR, which MariaDB's SHOW WARNINGS still reports after a table-less SELECT.
		if (database === '') {
			sql = 'SIGNAL SQLSTATE \'3D000\' SET MYSQL_ERRNO = 1046, MESSAGE_TEXT = \'No database selected\'';
		}
		if (await this.tryQuery(sql, false) === false) {
			return false;
		}
		this.database = database;
		return true;
	}

	/** SELECT DATABASE(), or false before one was chosen. */
	async currentDatabase(): Promise<DbiValue | false> {
		await this.connect();
		// The server may spell a name it was given differently, so only the absence of one is known here.
		return this.database === null ? false : this.fetchValue('SELECT DATABASE()');
	}

	escapeString(value: string): string {
		return escapeString(value);
	}

	escapeMysqlLikeString(value: string): string {
		return escapeMysqlLikeString(value);
	}

	getVersion(): number {
		return this.versionInt;
	}

	getVersionString(): string {
		return this.versionString;
	}

	getVersionComment(): string {
		return this.versionComment;
	}

	isMariaDB(): boolean {
		return this.mariaDb;
	}

	isMySql(): boolean {
		return !this.mariaDb;
	}

	isPercona(): boolean {
		return this.percona;
	}

	/** @@lower_case_table_names, as a string ('' when it is 0 or unknown). */
	async getLowerCaseNames(): Promise<string> {
		await this.connect();
		return this.lowerCaseTableNames;
	}

	/** Util::getCollateForIS(). */
	async getCollateForIS(): Promise<string> {
		return getCollateForIS(await this.getLowerCaseNames());
	}

	async getServerCollation(): Promise<string> {
		return String((await this.fetchValue('SELECT @@collation_server')) || '');
	}

	async getDbCollation(database: string): Promise<string> {
		const sql = `SELECT DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${escapeString(database)}' LIMIT 1`;
		return String((await this.fetchValue(sql)) || '');
	}

	/** DatabaseInterface::getCurrentUser(), e.g. "customer@%"; "@" when unknown. */
	async getCurrentUser(): Promise<string> {
		return this.rememberAccount('mysql_cur_user', async () => (await this.fetchValue('SELECT CURRENT_USER();')) || '@');
	}

	/** DatabaseInterface::getCurrentUserAndHost(): explode('@', CURRENT_USER()). */
	async getCurrentUserAndHost(): Promise<string[]> {
		const user = await this.getCurrentUser();
		return user.split('@');
	}

	/** DatabaseInterface::getCurrentRoles(); MySQL 8 and MariaDB 10.5 or later. */
	async getCurrentRoles(): Promise<string[]> {
		if ((this.mariaDb && this.versionInt < 100500) || this.versionInt < 80000) {
			return [];
		}
		return this.rememberAccount('mysql_cur_role', async () => {
			const role = await this.fetchValue('SELECT CURRENT_ROLE();');
			if (typeof role !== 'string' || role === 'NONE') {
				return [];
			}
			return role.replaceAll('`', '').split(',').map(item => item.trim());
		});
	}

	async getCurrentRolesAndHost(): Promise<string[][]> {
		const roles = await this.getCurrentRoles();
		return roles.map(role => role.split('@'));
	}

	/** DatabaseInterface::isSuperUser(): whether mysql.user is readable. */
	async isSuperUser(): Promise<boolean> {
		return this.rememberAccount('is_superuser', async () => {
			const result = await this.tryQuery('SELECT 1 FROM mysql.user LIMIT 1');
			return result !== false && result.numRows() > 0;
		});
	}

	/** DatabaseInterface::isGrantUser(). */
	async isGrantUser(): Promise<boolean> {
		return this.rememberAccount('is_grantuser', () => this.hasPrivilegeRow(getInformationSchemaDataForGranteeRequest));
	}

	/** DatabaseInterface::isCreateUser(). */
	async isCreateUser(): Promise<boolean> {
		return this.rememberAccount('is_createuser', () => this.hasPrivilegeRow(getInformationSchemaDataForCreateRequest));
	}

	/** Menu::getServerTabs()'s SessionCache entry 'binary_logs', reduced to whether there are any. */
	async hasBinaryLogs(): Promise<boolean> {
		return this.rememberAccount('binary_logs', async () => {
			const logs = await this.fetchResult('SHOW BINARY LOGS', 'Log_name');
			return logs.size > 0;
		});
	}

	/** CheckUserPrivileges::getPrivileges(); note its USE probes change the connection's default database, as upstream. */
	async getUserPrivileges(): Promise<UserPrivileges> {
		return this.remember('user_privileges', async () => {
			const [username = ''] = await this.getCurrentUserAndHost();
			if (username === '') {
				return unrestrictedPrivileges();
			}
			// analyseShowGrant() reuses the SessionCache result, so later requests skip SHOW GRANTS and its USE probes.
			const cached = this.options.sessionCache?.get('user_privileges');
			if (cached !== undefined) {
				return cached as UserPrivileges;
			}
			const grants = await this.tryQuery('SHOW GRANTS');
			const rows = grants === false ? null : grants.fetchAllColumn().map(value => value ?? '');
			const privileges = await analyseShowGrants(rows, async (sql) => {
				const used = await this.tryQuery(sql);
				return used === false ? this.getError() : null;
			});
			this.options.sessionCache?.set('user_privileges', privileges);
			return privileges;
		});
	}

	/** Whether the account may create a database: $GLOBALS['is_create_db_priv']. */
	async isCreateDatabaseUser(): Promise<boolean> {
		const privileges = await this.getUserPrivileges();
		return privileges.isCreateDbPriv;
	}

	/** $GLOBALS['dblist']->databases: ListDatabase, sorted like upstream, without only_db/hide_db (unset in production). */
	async getDatabaseList(): Promise<string[]> {
		return this.remember('dblist', async () => {
			await this.getUserPrivileges();
			const names = await this.fetchResult<string>('SELECT `SCHEMA_NAME` FROM `INFORMATION_SCHEMA`.`SCHEMATA`');
			const list = names.map(String);
			if (this.options.config.NaturalOrder) {
				return list.toSorted(strnatcasecmp);
			}
			return list.toSorted(phpCompareStrings);
		});
	}

	/**
	 * DatabaseInterface::getDatabasesFull() with information_schema. With $cfg['NaturalOrder'] (the default) upstream
	 * sorts and pages in PHP, which also turns the result into a list.
	 */
	async getDatabasesFull(database: string | null = null, forceStats = false, sortBy = 'SCHEMA_NAME', sortOrder = 'ASC', limitOffset = 0, limitCount: number | boolean = false): Promise<DbiRow[]> {
		const order = sortOrder.toUpperCase();
		const count = limitCount === true ? this.options.config.MaxDbList : limitCount;
		const natural = this.options.config.NaturalOrder;
		let limit = '';
		if (!natural && count) {
			limit = ` LIMIT ${count} OFFSET ${limitOffset}`;
		}
		let where = '';
		if (database !== null) {
			where = `WHERE \`SCHEMA_NAME\` LIKE '${escapeString(database)}'`;
		}
		const sql = getInformationSchemaDatabasesFullRequest(forceStats, where, sortBy, order, limit);
		const rows = await this.fetchResult(sql, 'SCHEMA_NAME');
		const allowed = new Set(await this.getDatabaseList());
		let databases = [...rows].filter(([name]) => allowed.has(name)).map(([, row]) => row);
		if (natural) {
			databases = databases.toSorted((first, second) => usortComparison(first, second, sortBy, order, true));
			if (count) {
				databases = databases.slice(limitOffset, limitOffset + Number(count));
			}
		}
		return databases;
	}

	/** DatabaseInterface::getTables(): table names of a database. */
	async getTables(database: string): Promise<string[]> {
		if (database === '') {
			return [];
		}
		const names = await this.fetchResult<string>(`SHOW TABLES FROM ${backquote(database)};`, null, 0);
		const tables = names.map(String);
		if (this.options.config.NaturalOrder) {
			return tables.toSorted(strnatcasecmp);
		}
		return tables;
	}

	/**
	 * DatabaseInterface::getTablesFull() for one database, keyed by table name. Falls back to SHOW TABLE STATUS when
	 * information_schema returns nothing, exactly as upstream does (also for empty databases).
	 */
	async getTablesFull(database: string, table: string | string[] = '', tblIsGroup = false, limitOffset = 0, limitCount: number | boolean = false, sortBy = 'Name', sortOrder = 'ASC', tableType: string | null = null): Promise<Map<string, DbiRow>> {
		const count = limitCount === true ? this.options.config.MaxTableList : limitCount;
		let names = table;
		let pagingApplied = false;
		if (count && Array.isArray(names) && sortBy === 'Name') {
			names = sortOrder === 'DESC' ? names.toReversed() : names;
			names = names.slice(limitOffset, limitOffset + Number(count));
			pagingApplied = true;
		}
		const collate = await this.getCollateForIS();
		const escapedNames = Array.isArray(names) ? names.map(name => escapeString(name)) : escapeString(names);
		let sql = getSqlForTablesFull([escapeString(database)], getTableCondition(escapedNames, tblIsGroup, tableType, collate), collate);
		sql += ` ORDER BY ${sortBy} ${sortOrder}`;
		if (count && !pagingApplied) {
			sql += ` LIMIT ${count} OFFSET ${limitOffset}`;
		}
		const bySchema = await this.fetchResult(sql, ['TABLE_SCHEMA', 'TABLE_NAME']);
		let tables = bySchema.get(database) ?? bySchema.get(database.toLowerCase()) ?? new Map<string, DbiRow>();
		if (sortBy === 'Name' && this.options.config.NaturalOrder) {
			tables = this.sortByKey(tables, sortOrder);
		} else if (sortBy === 'Data_length') {
			const size = (row: DbiRow): number => Number(row.Data_length) + Number(row.Index_length);
			const sorted = [...tables].toSorted(([, left], [, right]) => Math.sign(size(left) - size(right)));
			tables = new Map(sortOrder === 'DESC' ? sorted.toReversed() : sorted);
		}
		// Permission problems on any database directory empty information_schema, so upstream asks SHOW TABLE STATUS instead.
		if (tables.size === 0) {
			tables = await this.getTableStatusFallback(database, names, tblIsGroup, tableType, sortBy, sortOrder, pagingApplied ? false : count, limitOffset);
		}
		if (tables.size > 0) {
			this.cacheTableData(database, tables);
		}
		return tables;
	}

	/** Query\Cache::getCachedTableContent([db, table]). */
	getCachedTableContent(database: string, table: string): DbiRow | undefined {
		return this.tableCache.get(database)?.get(table);
	}

	/** Query\Cache::cacheTableContent([db, table, key], value), such as Table::countRecords()'s ExactRows. */
	cacheTableValue(database: string, table: string, key: string, value: string): void {
		const tables = this.tableCache.get(database) ?? new Map<string, DbiRow>();
		tables.set(table, { ...tables.get(table), [key]: value });
		this.tableCache.set(database, tables);
	}

	/** Query\Cache::clearTableCache(), after a change such as ALTER TABLE makes the cached status stale. */
	clearTableCache(): void {
		this.tableCache.clear();
	}

	/** DatabaseInterface::getColumns(). */
	async getColumns(database: string, table: string, full = false): Promise<Map<string, DbiRow>> {
		// Pages ask for both forms, so the full one answers the other too.
		const fields = await this.fetchResult(getColumnsSql(database, table, null, true), 'Field');
		if (!full) {
			for (const field of fields.values()) {
				delete field.Collation;
				delete field.Privileges;
				delete field.Comment;
			}
		}
		return this.attachIndexInfoToColumns(database, table, fields);
	}

	/** DatabaseInterface::getColumnNames(). */
	async getColumnNames(database: string, table: string): Promise<string[]> {
		const names = await this.fetchResult<string>(getColumnsSql(database, table, null, true), null, 'Field');
		return names.map(String);
	}

	/** DatabaseInterface::getColumnsFull() with information_schema, keyed by column name for a single table. */
	async getColumnsFull(database: string, table: string): Promise<Map<string, DbiRow>> {
		const [sql, keys] = getInformationSchemaColumnsFullRequest(escapeString(database), escapeString(table), null);
		// eslint-disable-next-line antislop/no-chained-type-assertions -- with the database and table fixed the request keys only by COLUMN_NAME, so the tree is one Map deep.
		return await this.fetchResult(sql, keys) as unknown as Map<string, DbiRow>;
	}

	/** DatabaseInterface::getTableIndexes(). */
	async getTableIndexes(database: string, table: string): Promise<DbiRow[]> {
		return this.fetchResult(getTableIndexesSql(database, table));
	}

	/** DatabaseInterface::getWarnings() as raw SHOW WARNINGS rows. */
	async getWarnings(): Promise<DbiRow[]> {
		const result = await this.tryQuery('SHOW WARNINGS', false);
		return result === false ? [] : result.fetchAllAssoc();
	}
}
