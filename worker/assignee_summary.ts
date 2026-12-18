/**
 * 管理者メニュー「担当者一覧」。指定タームの指定期間における、ログイン可能な各ユーザーの
 * 予定枚数・実績枚数・稼働工数と、稼働開始日・最新稼働日を集計する読み取り専用の集計。
 *
 * 期間（from〜to）は日本時間のカレンダー日で指定する（省略時はターム全体）。期間の影響を受けるのは
 * 配布履歴（activity_log）から求める値だけで、予定は期間に関係なく現在の担当の値:
 *   予定枚数 = その人が区画担当の区画の世帯数の合計（地図ヘッダで担当者フィルタを掛けたときと同じ）
 *   実績枚数 = 期間内に、その人が区画担当の区画で記録された枚数（delta）の合計（誰が記録したかは問わない）。
 *              ターム全体なら term_data.distributed_total の合計（地図ヘッダの実績）と一致する
 * 稼働の数え方は「担当者ベース」: 配布履歴の各記録を、記録した人ではなくその区画の（いまの）
 * 区画担当の稼働として数える。実運用ではほぼ担当者＝記録者で、こうすると
 * 「生産性 = 実績 ÷ 工数」が表の値のまま成り立つ（実績も担当区画の記録のため）。
 * 日付は日本時間のカレンダー日。
 * 稼働日 = その担当者の担当区画に、その日記録された枚数の合計が1以上の日。訂正（マイナスの記録）で
 * 差し引き0以下になった日は稼働日とみなさない。
 *   稼働開始日・最新稼働日 = 期間内の稼働日の最初の記録・最後の記録の日時
 *   person_days（工数）    = 期間内の稼働日の数。画面の「稼働工数(人日)」列（生産性 = 実績 ÷ 工数 は画面で計算）
 * 全体合計の工数は各メンバーの工数の合計。
 *
 * 実績グラフ（getAssigneeDaily）は、ターム全体の日別の記録枚数の合計を返す（期間指定は受けない）。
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
	planned_total: number;
}

interface ActivityRow {
	assignee_id: string;
	distributed_total: number;
	first_at: string;
	last_at: string;
	person_days: number;
}

export interface AssigneeSummaryRow {
	user_id: string;
	user_name: string;
	planned_total: number;
	/** 期間内に担当区画で記録された枚数の合計 */
	distributed_total: number;
	/** 期間内に担当区画に最初に記録があった日時（UTCのISO 8601）。記録がなければnull */
	first_activity_at: string | null;
	/** 期間内に担当区画に最後に記録があった日時（UTCのISO 8601）。記録がなければnull */
	last_activity_at: string | null;
	/** 工数: 期間内に担当区画に記録があった日数（日本時間の日付） */
	person_days: number;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export async function getAssigneeSummary(env: AssigneeSummaryEnv, url: URL): Promise<Response> {
	const termIdParam = url.searchParams.get('term_id');
	const termId = Number(termIdParam ?? '');
	if (!termIdParam || !Number.isInteger(termId) || termId <= 0) {
		return Response.json({ error: 'term_id を指定してください' }, { status: 400 });
	}

	// from/to はJSTのカレンダー日として解釈し、activity_log.updated_at（サーバーがtoISOString()で
	// 保存するUTCのISO 8601、T区切り・Z付き）と同じ書式のUTC境界に変換する（worker/gps_tracks.ts の
	// queryTracks と同じ考え方）。省略時はターム全体（下限・上限なし）
	const from = url.searchParams.get('from') || null;
	const to = url.searchParams.get('to') || null;
	if ((from && !DATE_PATTERN.test(from)) || (to && !DATE_PATTERN.test(to))) {
		return Response.json({ error: '期間の形式が不正です' }, { status: 400 });
	}
	const fromDate = from ? new Date(`${from}T00:00:00+09:00`) : null;
	const toDate = to ? new Date(`${to}T23:59:59.999+09:00`) : null;
	if ((fromDate && Number.isNaN(fromDate.getTime())) || (toDate && Number.isNaN(toDate.getTime()))) {
		return Response.json({ error: '期間の形式が不正です' }, { status: 400 });
	}
	if (fromDate && toDate && fromDate > toDate) {
		return Response.json({ error: '期間の開始日が終了日より後になっています' }, { status: 400 });
	}
	// ISO 8601のUTC文字列は文字列比較で前後を判定できる。下限・上限なしは比較が常に成り立つ値にする
	const fromTs = fromDate ? fromDate.toISOString() : '';
	const toTs = toDate ? toDate.toISOString() : '9999';

	const [activeUsers, assigned, activity] = await Promise.all([
		env.DB.prepare('SELECT user_id, name FROM users WHERE active = 1').all<ActiveUserRow>(),
		env.DB.prepare(
			`SELECT term_data.assignee_id AS assignee_id,
				SUM(areas.num_households) AS planned_total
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
			// 担当者×日で一度集計し、その日の合計が1以上の日だけを稼働日として数える
			`WITH daily AS (
				SELECT term_data.assignee_id AS assignee_id,
					SUM(activity_log.delta) AS day_total,
					MIN(activity_log.updated_at) AS first_at, MAX(activity_log.updated_at) AS last_at
				FROM activity_log
				JOIN term_data ON term_data.term_id = activity_log.term_id AND term_data.area_id = activity_log.area_id
				WHERE activity_log.term_id = ? AND term_data.assignee_id IS NOT NULL
				  AND activity_log.updated_at >= ? AND activity_log.updated_at <= ?
				GROUP BY term_data.assignee_id, date(activity_log.updated_at, '+9 hours')
			)
			SELECT assignee_id,
				COALESCE(SUM(day_total), 0) AS distributed_total,
				MIN(CASE WHEN day_total > 0 THEN first_at END) AS first_at,
				MAX(CASE WHEN day_total > 0 THEN last_at END) AS last_at,
				SUM(CASE WHEN day_total > 0 THEN 1 ELSE 0 END) AS person_days
			FROM daily
			GROUP BY assignee_id`,
		)
			.bind(termId, fromTs, toTs)
			.all<ActivityRow>(),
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
				planned_total: a?.planned_total ?? 0,
				distributed_total: act?.distributed_total ?? 0,
				first_activity_at: act?.first_at ?? null,
				last_activity_at: act?.last_at ?? null,
				person_days: act?.person_days ?? 0,
			};
		})
		.sort((a, b) => a.user_name.localeCompare(b.user_name, 'ja'));

	// 全体合計の工数は各メンバーの工数の合計。稼働開始日・最新稼働日は、メンバーの中で一番古い開始日・一番新しい最新稼働日
	// （ISO 8601のUTC文字列なので文字列比較で前後を判定できる）
	const total = rows.reduce(
		(acc, r) => ({
			planned_total: acc.planned_total + r.planned_total,
			distributed_total: acc.distributed_total + r.distributed_total,
			person_days: acc.person_days + r.person_days,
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
			planned_total: 0,
			distributed_total: 0,
			person_days: 0,
			first_activity_at: null as string | null,
			last_activity_at: null as string | null,
		},
	);

	return Response.json({ rows, total });
}

interface DailyRow {
	date: string;
	total: number;
}

/**
 * 担当者一覧の実績グラフ用。ターム全体の日別（日本時間の日付）の記録枚数の合計を返す。
 * user_id を指定すればその人の担当区画の分（担当者ベース。表の各行と同じ）、
 * 省略すればログイン可能なユーザー全員の担当区画の分（表の全体合計と同じ範囲）。
 * 記録がない日は含まない（日付を埋めるのは画面側）。
 */
export async function getAssigneeDaily(env: AssigneeSummaryEnv, url: URL): Promise<Response> {
	const termIdParam = url.searchParams.get('term_id');
	const termId = Number(termIdParam ?? '');
	if (!termIdParam || !Number.isInteger(termId) || termId <= 0) {
		return Response.json({ error: 'term_id を指定してください' }, { status: 400 });
	}
	const userId = url.searchParams.get('user_id') || null;

	// updated_at はUTCのISO 8601（Z付き）。'+9 hours' で日本時間の日付にする
	const assigneeCondition = userId
		? 'term_data.assignee_id = ?'
		: 'term_data.assignee_id IN (SELECT user_id FROM users WHERE active = 1)';
	const stmt = env.DB.prepare(
		`SELECT date(activity_log.updated_at, '+9 hours') AS date, SUM(activity_log.delta) AS total
		 FROM activity_log
		 JOIN term_data ON term_data.term_id = activity_log.term_id AND term_data.area_id = activity_log.area_id
		 WHERE activity_log.term_id = ? AND ${assigneeCondition}
		 GROUP BY date(activity_log.updated_at, '+9 hours')
		 ORDER BY date`,
	);
	const result = await (userId ? stmt.bind(termId, userId) : stmt.bind(termId)).all<DailyRow>();
	return Response.json({ days: result.results });
}
