// Port of Controllers\Table\FindReplaceController (/table/find-replace).
import { requestGoto } from './change.ts';
import { Message } from '../../../../lib/pma/message.ts';
import {
	pregReplaceAll,
	previewQuery,
	regexReplaceQuery,
	regexRowsQuery,
	replaceQuery,
} from '../../../../lib/pma/table-data/find-replace.ts';
import { nestedParams, phpScalar } from '../../../../lib/pma/table-data/php-params.ts';
import { getTypeClass } from '../../../../lib/pma/table-data/types.ts';
import { getMessage } from '../../core/generator.ts';
import { withMysqlDie } from '../server/mysql-die.ts';
import { checkDbTableExists, render } from '../table-structure/common.ts';

import type { PmaContext } from '../../core/context.ts';
import type { DbiValue } from '../../core/dbi.ts';
import type { Controller, ControllerContext } from '../../dispatcher.ts';

interface ColumnInfo {
	names: string[];
	types: string[];
}

async function loadColumns(context: PmaContext): Promise<ColumnInfo> {
	const info: ColumnInfo = { names: [], types: [] };
	const columns = await context.dbi.getColumns(context.db, context.table, true);
	for (const row of columns.values()) {
		info.names.push(row.Field ?? '');
		let type = row.Type ?? '';
		if (/^set/i.test(type) || /^enum/i.test(type)) {
			type = type.replaceAll(',', ', ');
		} else {
			if (!/BINARY\(/i.test(type)) {
				type = type.replaceAll(/binary/gi, '');
			}
			type = type.replaceAll(/zerofill/gi, '').replaceAll(/unsigned/gi, '').toLowerCase();
		}
		info.types.push(type === '' || type === '0' ? '&nbsp;' : type);
	}
	return info;
}

// Upstream blanks every matching cell when PCRE rejects the pattern; refusing leaves the data alone.
const UNSUPPORTED_PATTERN = 'This regular expression is invalid or uses syntax that is not supported here. No rows were changed.';

/** FindReplaceController::getRegexReplaceRows(): [original, replaced, count] rows, or null when the pattern cannot be applied. */
async function getRegexReplaceRows(context: PmaContext, column: string, find: string, replaceWith: string, charSet: string): Promise<[string, string, DbiValue][] | null> {
	const result = await context.dbi.fetchResult<DbiValue[]>(regexRowsQuery(column, context.db, context.table, find, charSet), 0);
	const rows = result.values().toArray();
	const replaced = pregReplaceAll(find, replaceWith, rows.map(row => row[0] ?? ''));
	if (replaced === null) {
		return null;
	}
	return rows.map((row, index) => [row[0] ?? '', replaced[index], row[2]]);
}

async function findReplace(context: ControllerContext): Promise<Response> {
	const { response, dbi } = context;
	const post = nestedParams(context.request.post);
	const info = await loadColumns(context);
	const charSet = String(await dbi.fetchValue('SELECT @@character_set_connection') ?? '');
	const missing = await checkDbTableExists(context);
	if (missing !== null) {
		return missing;
	}

	const columnIndex = phpScalar(post.columnIndex) ?? '';
	const column = info.names[Number.parseInt(columnIndex, 10)] ?? '';
	const replaceWith = phpScalar(post.replaceWith) ?? '';
	if (post.find !== undefined) {
		const find = phpScalar(post.find) ?? '';
		const useRegex = phpScalar(post.useRegex) === 'on';
		let result: DbiValue[][] | null;
		if (useRegex) {
			result = await getRegexReplaceRows(context, column, find, replaceWith, charSet);
		} else {
			const rows = await dbi.fetchResult<DbiValue[]>(previewQuery(column, context.db, context.table, find, replaceWith, charSet), 0);
			result = rows.values().toArray();
		}
		if (result === null) {
			response.setRequestStatus(false);
			response.addJSON('message', Message.error(UNSUPPORTED_PATTERN));
			return response.response();
		}
		response.addJSON('preview', await render(context, 'table/find_replace/replace_preview', {
			db: context.db,
			table: context.table,
			column_index: columnIndex,
			find,
			replace_with: replaceWith,
			use_regex: useRegex,
			result,
		}));
		return response.response();
	}

	response.addScriptFiles(['table/find_replace.js']);
	if (post.replace !== undefined) {
		const find = phpScalar(post.findString) ?? '';
		const useRegex = !['', '0', undefined].includes(phpScalar(post.useRegex));
		const input = { column, table: context.table, find, replaceWith, charSet };
		let sqlQuery = replaceQuery(input);
		if (useRegex) {
			const rows = await getRegexReplaceRows(context, column, find, replaceWith, charSet);
			if (rows === null) {
				response.setRequestStatus(false);
				response.addJSON('message', Message.error(UNSUPPORTED_PATTERN));
				return response.response();
			}
			sqlQuery = regexReplaceQuery(input, rows.map(([original, replaced]) => [original, replaced]));
		}
		await dbi.query(sqlQuery);
		response.globals.sqlQuery = sqlQuery;
		response.addHTML(await getMessage(context, 'Your SQL query has been executed successfully.', { type: 'success' }));
	}

	const types = Object.fromEntries(info.names.map((name, index) => [name, info.types[index].replace(/\(.*/s, '')]));
	response.addHTML(await render(context, 'table/find_replace/index', {
		db: context.db,
		table: context.table,
		goto: requestGoto(context),
		column_names: info.names,
		types,
		sql_types: { getTypeClass: (type: string) => getTypeClass(type) },
	}));
	return response.response();
}

export const controllers: Record<string, Controller> = {
	'Table/FindReplaceController': async context => withMysqlDie(context, async () => findReplace(context)),
};
