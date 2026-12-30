// Ports of Operations::adjustPrivileges*() and Routines::backupPrivileges(): keeps grants attached to objects that move or are copied.
// Upstream looks table, column and routine grants up under the database name with escaped underscores, which those tables never hold.
import { backquote } from '../../../lib/twig/sanitize.ts';

import type { PmaContext } from './context.ts';
import type { DatabaseInterface, DbiValue } from './dbi.ts';
import type { UserPrivileges } from '../../../lib/pma/user-privileges.ts';

interface TableName {
	db: string;
	table: string;
}

/** Column values of a mysql.* grant table row. */
type GrantKeys = Record<string, string>;

const canAdjustTables = (privileges: UserPrivileges): boolean => privileges.tablePriv && privileges.colPriv && privileges.isReloadPriv;
const canAdjustDatabases = (privileges: UserPrivileges): boolean => canAdjustTables(privileges) && privileges.dbPriv && privileges.procPriv;
const canAdjustRoutines = (privileges: UserPrivileges): boolean => privileges.procPriv && privileges.isReloadPriv;

const quote = (dbi: DatabaseInterface, value: string): string => `'${dbi.escapeString(value)}'`;

function assignments(dbi: DatabaseInterface, keys: GrantKeys, separator: string): string {
	return Object.entries(keys).map(([column, value]) => `${backquote(column)} = ${quote(dbi, value)}`).join(separator);
}

// A grant that already exists on the new name wins over the moved or copied one, so IGNORE skips it instead of failing half way.
async function moveGrants(dbi: DatabaseInterface, grantTable: string, from: GrantKeys, to: GrantKeys): Promise<void> {
	await dbi.query(`UPDATE IGNORE \`mysql\`.${backquote(grantTable)} SET ${assignments(dbi, to, ', ')} WHERE ${assignments(dbi, from, ' AND ')};`);
}

async function copyGrants(dbi: DatabaseInterface, grantTable: string, from: GrantKeys, to: GrantKeys): Promise<void> {
	const columns = await dbi.getColumnNames('mysql', grantTable);
	const values = columns.map(column => (Object.hasOwn(to, column) ? quote(dbi, to[column]) : backquote(column)));
	await dbi.query(`INSERT IGNORE INTO \`mysql\`.${backquote(grantTable)} (${columns.map(column => backquote(column)).join(', ')}) SELECT ${values.join(', ')} FROM \`mysql\`.${backquote(grantTable)} WHERE ${assignments(dbi, from, ' AND ')};`);
}

type Change = typeof moveGrants;

async function changeDatabase(context: PmaContext, change: Change, oldDb: string, newDb: string): Promise<boolean> {
	const { dbi } = context;
	if (!canAdjustDatabases(await dbi.getUserPrivileges())) {
		return false;
	}
	// mysql.db holds a pattern where _ is a wildcard; GRANT accepts the name with and without escaping it.
	const escaped = (name: string): string => name.replaceAll('_', String.raw`\_`);
	for (const pattern of new Set([escaped(oldDb), oldDb])) {
		await change(dbi, 'db', { Db: pattern }, { Db: escaped(newDb) });
	}
	for (const grantTable of ['tables_priv', 'columns_priv', 'procs_priv']) {
		await change(dbi, grantTable, { Db: oldDb }, { Db: newDb });
	}
	await dbi.tryQuery('FLUSH PRIVILEGES;');
	return true;
}

async function changeTable(context: PmaContext, change: Change, from: TableName, to: TableName): Promise<boolean> {
	const { dbi } = context;
	if (!canAdjustTables(await dbi.getUserPrivileges())) {
		return false;
	}
	for (const grantTable of ['tables_priv', 'columns_priv']) {
		await change(dbi, grantTable, { Db: from.db, Table_name: from.table }, { Db: to.db, Table_name: to.table });
	}
	await dbi.tryQuery('FLUSH PRIVILEGES;');
	return true;
}

// Each of these answers whether the account may change the grant tables; without that, the grants stay as they were.

/** Operations::adjustPrivilegesMoveDb(). */
export async function moveDatabasePrivileges(context: PmaContext, oldDb: string, newDb: string): Promise<boolean> {
	return changeDatabase(context, moveGrants, oldDb, newDb);
}

/** Operations::adjustPrivilegesCopyDb(). */
export async function copyDatabasePrivileges(context: PmaContext, oldDb: string, newDb: string): Promise<boolean> {
	return changeDatabase(context, copyGrants, oldDb, newDb);
}

/** Operations::adjustPrivilegesRenameOrMoveTable(). */
export async function moveTablePrivileges(context: PmaContext, from: TableName, to: TableName): Promise<boolean> {
	return changeTable(context, moveGrants, from, to);
}

/** Operations::adjustPrivilegesCopyTable(). */
export async function copyTablePrivileges(context: PmaContext, from: TableName, to: TableName): Promise<boolean> {
	return changeTable(context, copyGrants, from, to);
}

export interface RoutineName {
	name: string;
	type: string;
}

export interface RoutineGrants {
	columns: string[];
	rows: DbiValue[][];
}

/** Routines::backupPrivileges(): the grants on a routine, which MySQL deletes when the routine is dropped. */
export async function backupRoutinePrivileges(context: PmaContext, routine: RoutineName): Promise<RoutineGrants> {
	const { db, dbi } = context;
	if (!canAdjustRoutines(await dbi.getUserPrivileges())) {
		return { columns: [], rows: [] };
	}
	const keys = { Db: db, Routine_name: routine.name, Routine_type: routine.type };
	// MySQL 5.7 writes a zero Timestamp here itself but refuses one from a client, so the column is left to its default.
	const allColumns = await dbi.getColumnNames('mysql', 'procs_priv');
	const columns = allColumns.filter(column => column !== 'Timestamp');
	const result = await dbi.query(`SELECT ${columns.map(column => backquote(column)).join(', ')} FROM \`mysql\`.\`procs_priv\` WHERE ${assignments(dbi, keys, ' AND ')};`);
	return { columns, rows: result.fetchAllRows() };
}

/** The part of Routines::create() that puts the grants back under the routine's new name; answers whether there were any. */
export async function restoreRoutinePrivileges(context: PmaContext, grants: RoutineGrants, routine: RoutineName): Promise<boolean> {
	const { dbi } = context;
	const renamed: GrantKeys = { Routine_name: routine.name, Routine_type: routine.type };
	const literal = (value: DbiValue): string => (value === null ? 'NULL' : quote(dbi, value));
	for (const row of grants.rows) {
		const values = grants.columns.map((column, index) => literal(renamed[column] ?? row[index]));
		// CREATE has just granted the creator its default privileges, so their row may exist already.
		await dbi.query(`REPLACE INTO \`mysql\`.\`procs_priv\` (${grants.columns.map(column => backquote(column)).join(', ')}) VALUES (${values.join(', ')});`);
	}
	if (grants.rows.length === 0) {
		return false;
	}
	await dbi.tryQuery('FLUSH PRIVILEGES;');
	return true;
}
