import { csvResponse, toCsv } from './csv';

export interface ActivityLogEnv {
	DB: D1Database;
}

interface ActivityLogRow {
	log_id: number;
	term_id: number;
	term_name: string;
	area_id: string;
	city: string;
	ward: string;
	town: string;
	chome: string;
	block: string;
	updated_at: string;
	user_id: string;
	user_name: string;
	delta: number;
}

const LIST_QUERY = `
	SELECT activity_log.log_id, activity_log.term_id, terms.term_name, activity_log.area_id,
		areas.city, areas.ward, areas.town, areas.chome, areas.block,
		activity_log.updated_at, activity_log.user_id, activity_log.user_name, activity_log.delta
	FROM activity_log
	JOIN terms ON terms.term_id = activity_log.term_id
	JOIN areas ON areas.area_id = activity_log.area_id`;

async function queryActivityLog(env: ActivityLogEnv, termId: string | null): Promise<ActivityLogRow[]> {
	const stmt = termId
		? env.DB.prepare(`${LIST_QUERY} WHERE activity_log.term_id = ? ORDER BY activity_log.updated_at DESC`).bind(termId)
		: env.DB.prepare(`${LIST_QUERY} ORDER BY activity_log.updated_at DESC`);
	const { results } = await stmt.all<ActivityLogRow>();
	return results;
}

export async function listActivityLog(env: ActivityLogEnv, termId: string | null): Promise<Response> {
	return Response.json(await queryActivityLog(env, termId));
}

export async function exportActivityLogCsv(env: ActivityLogEnv, termId: string | null): Promise<Response> {
	const rows = await queryActivityLog(env, termId);
	const csv = toCsv(
		['log_id', '記録日時', 'ターム', 'area_id', '市区町村', '区', '町丁目', '丁目', '区画', '記録者ID', '記録者名', '増減枚数'],
		rows.map((r) => [
			r.log_id,
			r.updated_at,
			r.term_name,
			r.area_id,
			r.city,
			r.ward,
			r.town,
			r.chome,
			r.block,
			r.user_id,
			r.user_name,
			r.delta,
		]),
	);
	return csvResponse(csv, 'activity_log.csv');
}

/**
 * 1区画の更新履歴（区画のポップアップの「履歴」）。実績の増減（activity_log）と区画担当の変更（assignee_log）を
 * 合わせて新しい順に返す。「変更して記録」は両方が同じ時刻になるので、担当変更→実績の順に行われたものとして、
 * 新しい順では実績を先にする。
 */
export async function listAreaHistory(env: ActivityLogEnv, termId: string, areaId: string): Promise<Response> {
	const { results } = await env.DB.prepare(
		`SELECT 'record' AS kind, log_id, updated_at, user_name, delta,
			NULL AS old_assignee_name, NULL AS new_assignee_name, NULL AS via
		 FROM activity_log WHERE term_id = ?1 AND area_id = ?2
		 UNION ALL
		 SELECT 'assignee' AS kind, log_id, updated_at, user_name, NULL, old_assignee_name, new_assignee_name, via
		 FROM assignee_log WHERE term_id = ?1 AND area_id = ?2
		 ORDER BY updated_at DESC, kind DESC, log_id DESC`,
	)
		.bind(termId, areaId)
		.all();
	return Response.json(results);
}
