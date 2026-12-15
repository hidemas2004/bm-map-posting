/**
 * ユーザーマスタ（ログイン画面のプルダウン、ユーザー管理画面の一覧・CSV・明細単位の追加/修正/削除）。
 */

import type { SessionUser } from './auth';
import { csvResponse, parseCsv, stripBom, toCsv } from './csv';

export interface UsersEnv {
	DB: D1Database;
}

/** ログイン画面のユーザーIDプルダウン用（認証不要）。合言葉等の機微情報は含めない。 */
export async function listActiveUsers(env: UsersEnv): Promise<Response> {
	const { results } = await env.DB.prepare(
		'SELECT user_id, name FROM users WHERE active = 1 ORDER BY user_id',
	).all<{ user_id: string; name: string }>();
	return Response.json(results);
}

interface UserRow {
	user_id: string;
	name: string;
	role: '管理者' | '一般';
	active: number;
}

export async function listUsers(env: UsersEnv): Promise<Response> {
	const { results } = await env.DB.prepare(
		'SELECT user_id, name, role, active FROM users ORDER BY user_id',
	).all<UserRow>();
	return Response.json(results);
}

/** 合言葉は常に空欄でエクスポートする（ダウンロードしたCSVに現在の合言葉を平文で載せないため）。 */
export async function exportUsersCsv(env: UsersEnv): Promise<Response> {
	const { results } = await env.DB.prepare(
		'SELECT user_id, name, role, active FROM users ORDER BY user_id',
	).all<UserRow>();
	const csv = toCsv(
		['user_id', 'name', 'role', 'active', 'passphrase'],
		results.map((r) => [r.user_id, r.name, r.role, r.active, '']),
	);
	return csvResponse(csv, 'users.csv');
}

/**
 * ユーザーマスタ一括投入（管理者限定）。`user_id`が既存ならUPSERT、なければ新規追加。
 * CSVヘッダ: user_id, name, role, active, passphrase（passphrase以外は必須ヘッダ）。
 * passphrase列を空欄にすると、既存ユーザーの合言葉は変更しない（新規ユーザーは必須）。
 * role省略時は「一般」、active省略時は1（ログイン可）として扱う。
 */
export async function importUsers(request: Request, env: UsersEnv): Promise<Response> {
	const text = stripBom(await request.text());

	const rows = parseCsv(text);
	if (rows.length === 0) {
		return Response.json({ error: 'CSVが空です' }, { status: 400 });
	}

	const header = rows[0].map((h) => h.trim());
	const colIndex = {
		user_id: header.indexOf('user_id'),
		name: header.indexOf('name'),
		role: header.indexOf('role'),
		active: header.indexOf('active'),
		passphrase: header.indexOf('passphrase'),
	};
	if (colIndex.user_id === -1 || colIndex.name === -1) {
		return Response.json({ error: 'CSVヘッダに user_id, name が必要です' }, { status: 400 });
	}

	const dataRows = rows.slice(1);
	if (dataRows.length === 0) {
		return Response.json({ error: 'データ行がありません' }, { status: 400 });
	}

	const { results: existing } = await env.DB.prepare('SELECT user_id, passphrase FROM users').all<{
		user_id: string;
		passphrase: string;
	}>();
	const existingPassphrase = new Map(existing.map((u) => [u.user_id, u.passphrase]));

	const statements = [];
	for (const [i, r] of dataRows.entries()) {
		const lineNo = i + 2; // ヘッダ行ぶん+1、1始まりで+1
		const userId = (r[colIndex.user_id] ?? '').trim();
		const name = (r[colIndex.name] ?? '').trim();
		if (!userId || !name) {
			return Response.json({ error: `${lineNo}行目: user_id, name は必須です` }, { status: 400 });
		}

		const roleRaw = colIndex.role !== -1 ? (r[colIndex.role] ?? '').trim() : '';
		const role = roleRaw === '管理者' ? '管理者' : '一般';

		const activeRaw = colIndex.active !== -1 ? (r[colIndex.active] ?? '').trim() : '1';
		const active = activeRaw === '0' || activeRaw.toLowerCase() === 'false' ? 0 : 1;

		const passphraseInput = colIndex.passphrase !== -1 ? (r[colIndex.passphrase] ?? '').trim() : '';
		const passphrase = passphraseInput || existingPassphrase.get(userId);
		if (!passphrase) {
			return Response.json(
				{ error: `${lineNo}行目: 新規ユーザー(${userId})には passphrase が必要です` },
				{ status: 400 },
			);
		}

		statements.push(
			env.DB.prepare(
				`INSERT INTO users (user_id, name, passphrase, role, active)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(user_id) DO UPDATE SET
				   name = excluded.name, passphrase = excluded.passphrase,
				   role = excluded.role, active = excluded.active`,
			).bind(userId, name, passphrase, role, active),
		);
	}
	await env.DB.batch(statements);

	return Response.json({ imported: statements.length });
}

// ---- 明細単位の追加・修正・削除（管理者限定。CSV取込とは別に、画面から1人ずつ操作する） ----

type Role = '管理者' | '一般';

function parseRole(value: unknown): Role | null {
	return value === '管理者' || value === '一般' ? value : null;
}

/**
 * 新しいuser_idを採番する。管理者は adminNN、一般は userNN（NNは2桁ゼロ埋め、100以上はそのまま）。
 * NN はその権限で登録されている人数＋1。そのIDが既に使われていたら（削除や権限変更で起こる）、
 * 空いている番号まで1ずつ進める。
 */
async function nextUserId(env: UsersEnv, role: Role): Promise<string> {
	const prefix = role === '管理者' ? 'admin' : 'user';
	const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE role = ?').bind(role).first<number>('n');
	const { results } = await env.DB.prepare('SELECT user_id FROM users').all<{ user_id: string }>();
	const used = new Set(results.map((r) => r.user_id));
	let n = (count ?? 0) + 1;
	while (used.has(`${prefix}${String(n).padStart(2, '0')}`)) n++;
	return `${prefix}${String(n).padStart(2, '0')}`;
}

/** ユーザーを1人追加する。user_idは自動採番、ログイン可で登録する。 */
export async function createUser(request: Request, env: UsersEnv): Promise<Response> {
	type Body = { name?: unknown; role?: unknown; passphrase?: unknown };
	const body = await request.json<Body>().catch((): Body => ({}));
	const name = String(body.name ?? '').trim();
	const passphrase = String(body.passphrase ?? '').trim();
	const role = parseRole(body.role);
	if (!name) return Response.json({ error: '氏名を入力してください' }, { status: 400 });
	if (!role) return Response.json({ error: '権限を選択してください' }, { status: 400 });
	if (!passphrase) return Response.json({ error: '合言葉を入力してください' }, { status: 400 });

	// 同時に追加されて同じIDになった場合に備え、主キー衝突なら採番し直す
	for (let attempt = 0; attempt < 3; attempt++) {
		const userId = await nextUserId(env, role);
		const result = await env.DB.prepare(
			'INSERT OR IGNORE INTO users (user_id, name, passphrase, role, active) VALUES (?, ?, ?, ?, 1)',
		)
			.bind(userId, name, passphrase, role)
			.run();
		if (result.meta.changes === 1) return Response.json({ user_id: userId });
	}
	return Response.json({ error: 'ユーザーIDの割り当てに失敗しました。もう一度お試しください' }, { status: 409 });
}

/**
 * ユーザーを1人修正する（氏名・権限・ログイン可否・合言葉）。合言葉が空欄なら変更しない（CSV取込と同じ規則）。
 * 管理者が自分自身を締め出さないよう、自分の権限を一般にすること・ログイン不可にすることは断る。
 * 氏名・権限・ログイン可否を変えると、その人のログイン中の端末はセッション更新時に失効する（worker/auth.ts）。
 */
export async function updateUser(request: Request, env: UsersEnv, admin: SessionUser, userId: string): Promise<Response> {
	type Body = { name?: unknown; role?: unknown; active?: unknown; passphrase?: unknown };
	const body = await request.json<Body>().catch((): Body => ({}));
	const name = String(body.name ?? '').trim();
	const passphrase = String(body.passphrase ?? '').trim();
	const role = parseRole(body.role);
	const active = body.active === 1 || body.active === true ? 1 : body.active === 0 || body.active === false ? 0 : null;
	if (!name) return Response.json({ error: '氏名を入力してください' }, { status: 400 });
	if (!role) return Response.json({ error: '権限を選択してください' }, { status: 400 });
	if (active === null) return Response.json({ error: 'ログイン可否を選択してください' }, { status: 400 });
	if (userId === admin.user_id && (role !== '管理者' || active !== 1)) {
		return Response.json(
			{ error: '自分自身の権限を一般にしたり、ログイン不可にしたりすることはできません' },
			{ status: 400 },
		);
	}

	const result = passphrase
		? await env.DB.prepare('UPDATE users SET name = ?, role = ?, active = ?, passphrase = ? WHERE user_id = ?')
				.bind(name, role, active, passphrase, userId)
				.run()
		: await env.DB.prepare('UPDATE users SET name = ?, role = ?, active = ? WHERE user_id = ?')
				.bind(name, role, active, userId)
				.run();
	if (result.meta.changes === 0) {
		return Response.json({ error: '指定されたユーザーが見つかりません（削除された可能性があります）' }, { status: 404 });
	}
	return Response.json({ ok: true });
}

/**
 * 削除を断る参照先。外部キーのあるもの（担当・配布記録）に加え、外部キーは無いが利用者の履歴として
 * user_id を残しているものも含める（削除すると履歴の主がわからなくなるため）。
 */
const USER_REFERENCES: { label: string; sql: string }[] = [
	{ label: '区画担当', sql: 'SELECT 1 FROM term_data WHERE assignee_id = ?1 LIMIT 1' },
	{ label: 'エリア担当', sql: 'SELECT 1 FROM term_data WHERE area_manager_id = ?1 LIMIT 1' },
	{ label: 'エリア担当', sql: 'SELECT 1 FROM areas WHERE area_manager_id = ?1 LIMIT 1' },
	{ label: '配布の記録', sql: 'SELECT 1 FROM activity_log WHERE user_id = ?1 LIMIT 1' },
	{ label: '担当の変更の記録', sql: 'SELECT 1 FROM assignee_log WHERE user_id = ?1 LIMIT 1' },
	{ label: '軌跡の記録', sql: 'SELECT 1 FROM gps_tracks WHERE user_id = ?1 LIMIT 1' },
	{ label: 'ビラの入出庫の記録', sql: 'SELECT 1 FROM flyer_transactions WHERE user_id = ?1 LIMIT 1' },
	{ label: '倉庫の更新記録', sql: 'SELECT 1 FROM flyer_warehouses WHERE updated_by_id = ?1 LIMIT 1' },
	{ label: 'コメント', sql: 'SELECT 1 FROM comments WHERE created_by_id = ?1 OR updated_by_id = ?1 LIMIT 1' },
	{ label: '計画文書の変更履歴', sql: 'SELECT 1 FROM plan_revisions WHERE created_by_id = ?1 LIMIT 1' },
];

/** ユーザーを1人削除する。自分自身や、担当・記録などから参照されているユーザーは削除できない。 */
export async function deleteUser(env: UsersEnv, admin: SessionUser, userId: string): Promise<Response> {
	if (userId === admin.user_id) {
		return Response.json({ error: '自分自身は削除できません' }, { status: 400 });
	}
	const found = await env.DB.batch(USER_REFERENCES.map((r) => env.DB.prepare(r.sql).bind(userId)));
	const labels = [...new Set(USER_REFERENCES.filter((_, i) => found[i].results.length > 0).map((r) => r.label))];
	if (labels.length > 0) {
		return Response.json(
			{
				error: `${labels.join('・')}があるため削除できません。使わなくなったユーザーは「修正」でログイン不可にしてください`,
			},
			{ status: 409 },
		);
	}
	const result = await env.DB.prepare('DELETE FROM users WHERE user_id = ?').bind(userId).run();
	if (result.meta.changes === 0) {
		return Response.json({ error: '指定されたユーザーが見つかりません（削除された可能性があります）' }, { status: 404 });
	}
	return Response.json({ ok: true });
}
