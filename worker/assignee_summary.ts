/**
 * 管理者メニュー「担当者一覧」。指定タームにおける、ログイン可能な各ユーザーの
 * 担当区画数・予定枚数・実績枚数と、稼働開始日・最新稼働日（そのタームの配布履歴の
 * 最初と最後の記録日時）を集計する読み取り専用の集計（worker/history_summary.ts と同じ形）。
 *
 * 予定枚数・実績枚数は地図ヘッダで担当者フィルタを掛けたときの値と同じ定義:
 *   予定枚数 = その人が区画担当の区画の世帯数の合計
 *   実績枚数 = その人が区画担当の区画の配布実績の合計（誰が記録したかは問わない）
 * 稼働の数え方は「担当者ベース」: 配布履歴（activity_log）の各記録を、記録した人ではなく
 * その区画の（いまの）区画担当の稼働として数える。実運用ではほぼ担当者＝記録者で、こうすると
 * 「生産性 = 実績 ÷ 工数」が表の値のまま成り立つ（実績も担当区画の値のため）。
 * 日付は日本時間のカレンダー日。
 *   稼働開始日・最新稼働日 = 担当区画に記録があった最初・最後の日時
 *   person_days（工数）    = 担当区画に記録があった日の数（生産性 = 実績 ÷ 工数 は画面で計算）
 *
 * ターム全体の稼働状況（term_stats）も同じく、ログイン可能なユーザーが担当する区画の履歴から求める:
 *   work_days   稼働日数 = 記録があった日の数
 *   workers     稼働人数 = 記録があった担当者の数
 *   person_days 稼働工数 = 「担当者×日」の組の数（＝各メンバーの工数の合計）
 *   recorded_total        = 記録された枚数の合計（参考。担当区画の実績の合計と一致する）
 */

export interface AssigneeSummaryEnv {
	DB: D1Database;
}

interface ActiveUserRow {
	user_id: string;
	name: string;
}

interface AssignedRow {
	assignee_id: string;
	area_count: number;
	planned_total: number;
	distributed_total: number;
}

interface TermStatsRow {
	work_days: number;
	workers: number;
	person_days: number;
	recorded_total: number;
}

interface ActivityRow {
	assignee_id: string;
	first_at: string;
	last_at: string;
	person_days: number;
}

export interface AssigneeSummaryRow {
	user_id: string;
	user_name: string;
	area_count: number;
	planned_total: number;
	distributed_total: number;
	/** そのタームで担当区画に最初に記録があった日時（UTCのISO 8601）。記録がなければnull */
	first_activity_at: string | null;
	/** そのタームで担当区画に最後に記録があった日時（UTCのISO 8601）。記録がなければnull */
	last_activity_at: string | null;
	/** 工数: そのタームで担当区画に記録があった日数（日本時間の日付） */
	person_days: number;
}

export async function getAssigneeSummary(env: AssigneeSummaryEnv, termIdParam: string | null): Promise<Response> {
	const termId = Number(termIdParam ?? '');
	if (!termIdParam || !Number.isInteger(termId) || termId <= 0) {
		return Response.json({ error: 'term_id を指定してください' }, { status: 400 });
	}

	const [activeUsers, assigned, activity, termStats] = await Promise.all([
		env.DB.prepare('SELECT user_id, name FROM users WHERE active = 1').all<ActiveUserRow>(),
		env.DB.prepare(
			`SELECT term_data.assignee_id AS assignee_id,
				COUNT(*) AS area_count,
				SUM(areas.num_households) AS planned_total,
				SUM(term_data.distributed_total) AS distributed_total
			 FROM term_data
			 JOIN areas ON areas.area_id = term_data.area_id
			 WHERE term_data.term_id = ? AND term_data.assignee_id IS NOT NULL
			 GROUP BY term_data.assignee_id`,
		)
			.bind(termId)
			.all<AssignedRow>(),
		env.DB.prepare(
			// 別名を user_id にしないこと。結合した activity_log.user_id（記録者）と名前が衝突し、
			// D1 では記録者の値が返ってくる（wrangler d1 execute で直接実行すると担当者が返るので気づきにくい）
			`SELECT term_data.assignee_id AS assignee_id,
				MIN(activity_log.updated_at) AS first_at, MAX(activity_log.updated_at) AS last_at,
				COUNT(DISTINCT date(activity_log.updated_at, '+9 hours')) AS person_days
			 FROM activity_log
			 JOIN term_data ON term_data.term_id = activity_log.term_id AND term_data.area_id = activity_log.area_id
			 WHERE activity_log.term_id = ? AND term_data.assignee_id IS NOT NULL
			 GROUP BY term_data.assignee_id`,
		)
			.bind(termId)
			.all<ActivityRow>(),
		// updated_at はUTCのISO 8601（Z付き）。'+9 hours' で日本時間の日付にする
		env.DB.prepare(
			`SELECT COUNT(DISTINCT date(activity_log.updated_at, '+9 hours')) AS work_days,
				COUNT(DISTINCT term_data.assignee_id) AS workers,
				COUNT(DISTINCT term_data.assignee_id || '|' || date(activity_log.updated_at, '+9 hours')) AS person_days,
				COALESCE(SUM(activity_log.delta), 0) AS recorded_total
			 FROM activity_log
			 JOIN term_data ON term_data.term_id = activity_log.term_id AND term_data.area_id = activity_log.area_id
			 WHERE activity_log.term_id = ?
			   AND term_data.assignee_id IN (SELECT user_id FROM users WHERE active = 1)`,
		)
			.bind(termId)
			.first<TermStatsRow>(),
	]);

	const assignedByUser = new Map(assigned.results.map((r) => [r.assignee_id, r]));
	const activityByUser = new Map(activity.results.map((r) => [r.assignee_id, r]));

	const rows: AssigneeSummaryRow[] = activeUsers.results
		.map((u) => {
			const a = assignedByUser.get(u.user_id);
			const act = activityByUser.get(u.user_id);
			return {
				user_id: u.user_id,
				user_name: u.name,
				area_count: a?.area_count ?? 0,
				planned_total: a?.planned_total ?? 0,
				distributed_total: a?.distributed_total ?? 0,
				first_activity_at: act?.first_at ?? null,
				last_activity_at: act?.last_at ?? null,
				person_days: act?.person_days ?? 0,
			};
		})
		.sort((a, b) => a.user_name.localeCompare(b.user_name, 'ja'));

	// 全体合計の稼働開始日・最新稼働日は、メンバーの中で一番古い開始日・一番新しい最新稼働日
	// （ISO 8601のUTC文字列なので文字列比較で前後を判定できる）
	const total = rows.reduce(
		(acc, r) => ({
			area_count: acc.area_count + r.area_count,
			planned_total: acc.planned_total + r.planned_total,
			distributed_total: acc.distributed_total + r.distributed_total,
			first_activity_at:
				r.first_activity_at && (!acc.first_activity_at || r.first_activity_at < acc.first_activity_at)
					? r.first_activity_at
					: acc.first_activity_at,
			last_activity_at:
				r.last_activity_at && (!acc.last_activity_at || r.last_activity_at > acc.last_activity_at)
					? r.last_activity_at
					: acc.last_activity_at,
		}),
		{
			area_count: 0,
			planned_total: 0,
			distributed_total: 0,
			first_activity_at: null as string | null,
			last_activity_at: null as string | null,
		},
	);

	const term_stats: TermStatsRow = {
		work_days: termStats?.work_days ?? 0,
		workers: termStats?.workers ?? 0,
		person_days: termStats?.person_days ?? 0,
		recorded_total: termStats?.recorded_total ?? 0,
	};

	return Response.json({ rows, total, term_stats });
}
