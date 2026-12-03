import type { SessionUser } from './auth';

/**
 * ビラ管理（public/flyers.html）と倉庫管理（public/warehouses.html）。倉庫ごとのビラの在庫と入出庫の履歴
 * （テーブルは migrations/0018_flyer_stock.sql）。term/area に紐づかない独立データ。
 *   - 倉庫の一覧・入出庫の記録・履歴の参照は全員、倉庫の追加・修正・削除は管理者のみ（権限の判定は worker/index.ts）
 *   - 在庫は列で持たず「入庫の合計 − 出庫の合計」で求める
 *   - 出庫は在庫を超えられない。判定と追加を1つのSQL文で行うので、同時に出庫してもマイナスにならない
 *   - 倉庫の削除は deleted = 1 にするだけ（一覧に出さず、入出庫もできなくする。履歴は残す）
 */

export interface FlyersEnv {
	DB: D1Database;
}

const NAME_MAX = 100;
const MEMO_MAX = 200;
const URL_MAX = 2000;
const QUANTITY_MAX = 1_000_000;

/** 倉庫の在庫（入庫の合計 − 出庫の合計）を求めるSQL。? に倉庫IDを1つ渡す */
const STOCK_SQL = `COALESCE((SELECT SUM(CASE kind WHEN 'in' THEN quantity ELSE -quantity END)
	FROM flyer_transactions WHERE warehouse_id = ?), 0)`;

interface WarehouseRow {
	warehouse_id: number;
	name: string;
	map_url: string;
	stock: number;
}

interface TransactionRow {
	tx_id: number;
	kind: 'in' | 'out';
	quantity: number;
	memo: string;
	created_at: string;
	user_name: string;
}

/**
 * 住所リンクとして受け付けるURL。画面ではそのままリンクにするので、javascript: などを入れさせないよう
 * https の Google マップのURL（共有の短縮URLを含む）だけにする
 */
function isGoogleMapsUrl(value: string): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.protocol !== 'https:') return false;
	const host = url.hostname.toLowerCase();
	if (host === 'maps.app.goo.gl' || host === 'maps.google.com' || host === 'maps.google.co.jp') return true;
	if (host === 'goo.gl') return url.pathname.startsWith('/maps');
	if (['www.google.com', 'google.com', 'www.google.co.jp', 'google.co.jp'].includes(host)) {
		return url.pathname.startsWith('/maps');
	}
	return false;
}

function parseId(value: string): number | null {
	const id = Number(value);
	return Number.isInteger(id) && id > 0 ? id : null;
}

/** 倉庫の名称・住所リンクを検査する。問題があればエラーのレスポンスを返す */
function validateWarehouse(body: { name?: unknown; map_url?: unknown }): { name: string; mapUrl: string } | Response {
	const name = String(body.name ?? '').trim();
	if (!name) {
		return Response.json({ error: '倉庫名称を入力してください' }, { status: 400 });
	}
	if (name.length > NAME_MAX) {
		return Response.json({ error: `倉庫名称は${NAME_MAX}文字以内にしてください` }, { status: 400 });
	}
	const mapUrl = String(body.map_url ?? '').trim();
	if (mapUrl && (mapUrl.length > URL_MAX || !isGoogleMapsUrl(mapUrl))) {
		return Response.json(
			{ error: '住所リンクには Google マップのリンク（https://maps.app.goo.gl/… など）を入れてください' },
			{ status: 400 },
		);
	}
	return { name, mapUrl };
}

export async function listWarehouses(env: FlyersEnv): Promise<Response> {
	const { results } = await env.DB.prepare(
		`SELECT w.warehouse_id, w.name, w.map_url,
			COALESCE(SUM(CASE t.kind WHEN 'in' THEN t.quantity WHEN 'out' THEN -t.quantity END), 0) AS stock
		 FROM flyer_warehouses w
		 LEFT JOIN flyer_transactions t ON t.warehouse_id = w.warehouse_id
		 WHERE w.deleted = 0
		 GROUP BY w.warehouse_id`,
	).all<WarehouseRow>();
	results.sort((a, b) => a.name.localeCompare(b.name, 'ja') || a.warehouse_id - b.warehouse_id);
	return Response.json(results);
}

export async function createWarehouse(request: Request, env: FlyersEnv, user: SessionUser): Promise<Response> {
	const body = await request.json<{ name?: unknown; map_url?: unknown }>().catch(() => ({}));
	const validated = validateWarehouse(body);
	if (validated instanceof Response) return validated;
	const now = new Date().toISOString();
	const result = await env.DB.prepare(
		`INSERT INTO flyer_warehouses (name, map_url, created_at, updated_at, updated_by_id, updated_by_name)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	)
		.bind(validated.name, validated.mapUrl, now, now, user.user_id, user.name)
		.run();
	return Response.json({ warehouse_id: result.meta.last_row_id, name: validated.name, map_url: validated.mapUrl });
}

export async function updateWarehouse(request: Request, env: FlyersEnv, user: SessionUser, idParam: string): Promise<Response> {
	const id = parseId(idParam);
	if (id === null) {
		return Response.json({ error: '倉庫の指定が不正です' }, { status: 400 });
	}
	const body = await request.json<{ name?: unknown; map_url?: unknown }>().catch(() => ({}));
	const validated = validateWarehouse(body);
	if (validated instanceof Response) return validated;
	const result = await env.DB.prepare(
		`UPDATE flyer_warehouses SET name = ?, map_url = ?, updated_at = ?, updated_by_id = ?, updated_by_name = ?
		 WHERE warehouse_id = ? AND deleted = 0`,
	)
		.bind(validated.name, validated.mapUrl, new Date().toISOString(), user.user_id, user.name, id)
		.run();
	if (result.meta.changes === 0) {
		return Response.json({ error: '指定された倉庫が見つかりません（削除された可能性があります）' }, { status: 404 });
	}
	return Response.json({ warehouse_id: id, name: validated.name, map_url: validated.mapUrl });
}

export async function deleteWarehouse(env: FlyersEnv, user: SessionUser, idParam: string): Promise<Response> {
	const id = parseId(idParam);
	if (id === null) {
		return Response.json({ error: '倉庫の指定が不正です' }, { status: 400 });
	}
	const result = await env.DB.prepare(
		`UPDATE flyer_warehouses SET deleted = 1, updated_at = ?, updated_by_id = ?, updated_by_name = ?
		 WHERE warehouse_id = ? AND deleted = 0`,
	)
		.bind(new Date().toISOString(), user.user_id, user.name, id)
		.run();
	if (result.meta.changes === 0) {
		return Response.json({ error: '指定された倉庫が見つかりません（削除された可能性があります）' }, { status: 404 });
	}
	return Response.json({ ok: true });
}

/** 入庫・出庫を記録し、記録後の在庫を返す */
export async function recordTransaction(request: Request, env: FlyersEnv, user: SessionUser, idParam: string): Promise<Response> {
	const id = parseId(idParam);
	if (id === null) {
		return Response.json({ error: '倉庫の指定が不正です' }, { status: 400 });
	}
	type Body = { kind?: unknown; quantity?: unknown; memo?: unknown };
	const body = await request.json<Body>().catch((): Body => ({}));
	const kind = body.kind;
	if (kind !== 'in' && kind !== 'out') {
		return Response.json({ error: '入庫か出庫かを選んでください' }, { status: 400 });
	}
	const quantity = body.quantity;
	if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > QUANTITY_MAX) {
		return Response.json({ error: `枚数は1〜${QUANTITY_MAX.toLocaleString('ja-JP')}の整数で入力してください` }, { status: 400 });
	}
	const memo = String(body.memo ?? '').trim();
	if (memo.length > MEMO_MAX) {
		return Response.json({ error: `メモは${MEMO_MAX}文字以内にしてください` }, { status: 400 });
	}

	// 倉庫が削除されていないこと・出庫なら在庫が足りることを、追加と同じ1文で確かめる
	// （別々に調べてから追加すると、同時に出庫されたときに在庫がマイナスになりうるため）
	const result = await env.DB.prepare(
		`INSERT INTO flyer_transactions (warehouse_id, kind, quantity, memo, created_at, user_id, user_name)
		 SELECT ?, ?, ?, ?, ?, ?, ?
		 WHERE EXISTS (SELECT 1 FROM flyer_warehouses WHERE warehouse_id = ? AND deleted = 0)
		   AND (? = 'in' OR ${STOCK_SQL} >= ?)`,
	)
		.bind(id, kind, quantity, memo, new Date().toISOString(), user.user_id, user.name, id, kind, id, quantity)
		.run();

	const after = await env.DB.prepare(
		`SELECT deleted, ${STOCK_SQL} AS stock FROM flyer_warehouses WHERE warehouse_id = ?`,
	)
		.bind(id, id)
		.first<{ deleted: number; stock: number }>();
	if (result.meta.changes === 0) {
		if (!after || after.deleted) {
			return Response.json({ error: '指定された倉庫が見つかりません（削除された可能性があります）' }, { status: 404 });
		}
		return Response.json(
			{ error: `在庫（${after.stock.toLocaleString('ja-JP')}枚）より多くは出庫できません`, stock: after.stock },
			{ status: 400 },
		);
	}
	return Response.json({ ok: true, stock: after?.stock ?? 0 });
}

/** 倉庫の入出庫の履歴（新しい順）。削除した倉庫は404 */
export async function listTransactions(env: FlyersEnv, idParam: string): Promise<Response> {
	const id = parseId(idParam);
	if (id === null) {
		return Response.json({ error: '倉庫の指定が不正です' }, { status: 400 });
	}
	const warehouse = await env.DB.prepare(
		`SELECT name, ${STOCK_SQL} AS stock FROM flyer_warehouses WHERE warehouse_id = ? AND deleted = 0`,
	)
		.bind(id, id)
		.first<{ name: string; stock: number }>();
	if (!warehouse) {
		return Response.json({ error: '指定された倉庫が見つかりません（削除された可能性があります）' }, { status: 404 });
	}
	const { results } = await env.DB.prepare(
		`SELECT tx_id, kind, quantity, memo, created_at, user_name
		 FROM flyer_transactions WHERE warehouse_id = ? ORDER BY tx_id DESC`,
	)
		.bind(id)
		.all<TransactionRow>();
	return Response.json({ name: warehouse.name, stock: warehouse.stock, transactions: results });
}
