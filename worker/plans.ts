/**
 * 計画文書（メニュー「計画参照」、public/plans.html）。
 * 地域ごとに1つのMarkdown文書を持ち、保存するたびに全文を D1 の plan_revisions に1行追加する
 * （migrations/0017_plan_document.sql）。閲覧・変更履歴は全員、編集（保存）とファイルのアップロードは管理者のみ。
 *
 * 文書中の画像・添付ファイルは地域ごとの R2 バケット（binding: PLANS）に置く。
 *   - 新しくアップロードしたものはキー `assets/<ランダムID>/<元のファイル名>`。
 *   - 旧仕様（PDFの一覧）でアップロードしたPDFは、ファイル名そのもののキーで残っている。
 *     版がまだ無い間は、それらへのリンク一覧を初版の案として返す（defaultBody）。
 * 文書中では `/plans/file/<encodeURIComponent(キー)>` で参照する。画面は描画後に、
 *   - 画像は認証付きの GET /api/plan/files/<キー> で取り込み、
 *   - リンクはタップ時に POST /api/plan/files/<キー>/link で5分間だけ有効な署名付きURLをもらって開く
 * （<img>・<a> からは Authorization ヘッダを付けられないため）。署名鍵は SESSION_SECRET（worker/auth.ts と共通）。
 */
import { fromBase64Url, hmacKey, toBase64Url, type SessionUser } from './auth';

export interface PlansEnv {
	DB: D1Database;
	PLANS: R2Bucket;
	SESSION_SECRET: string;
}

const MAX_BODY_CHARS = 500_000;
const MAX_SUMMARY_CHARS = 500;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_NAME_LENGTH = 200;
const LINK_TTL_SECONDS = 5 * 60;
const ASSET_PREFIX = 'assets/';

/**
 * アップロードを受け付ける形式（拡張子→Content-Type）。
 * SVG・HTML等は同一オリジンで開くとスクリプトが動きうるため受け付けない。
 */
const ALLOWED_TYPES: Record<string, string> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	pdf: 'application/pdf',
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	csv: 'text/csv; charset=utf-8',
	txt: 'text/plain; charset=utf-8',
};
/** ブラウザ内で表示（inline）してよい形式。それ以外はダウンロード（attachment）させる */
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf']);

function extensionOf(name: string): string {
	const m = name.match(/\.([A-Za-z0-9]+)$/);
	return m ? m[1].toLowerCase() : '';
}

function decodeKey(encoded: string): string | null {
	try {
		const key = decodeURIComponent(encoded);
		return key && !key.includes('\0') ? key : null;
	} catch {
		return null;
	}
}

/** Markdownのリンク文字列中で意味を持つ文字を逃がす */
function escapeLinkText(text: string): string {
	return text.replace(/([\\\[\]])/g, '\\$1');
}

export function fileUrl(key: string): string {
	return `/plans/file/${encodeURIComponent(key)}`;
}

/** 版がまだ無いときに返す初版の案（旧仕様でアップロードされたPDFへのリンク一覧を入れる） */
async function defaultBody(env: PlansEnv): Promise<string> {
	const names: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.PLANS.list({ cursor });
		for (const obj of page.objects) {
			if (!obj.key.startsWith(ASSET_PREFIX)) names.push(obj.key);
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	names.sort((a, b) => a.localeCompare(b, 'ja', { numeric: true }));

	let body = '# 計画\n\nここに計画を書きます（管理者は上の「編集」から編集できます）。\n';
	if (names.length > 0) {
		body += '\n## 資料\n\n' + names.map((n) => `- [${escapeLinkText(n)}](${fileUrl(n)})`).join('\n') + '\n';
	}
	return body;
}

interface RevisionRow {
	rev_id: number;
	body: string;
	summary: string;
	created_at: string;
	created_by_name: string;
}

export async function getPlan(env: PlansEnv): Promise<Response> {
	const latest = await env.DB.prepare(
		'SELECT rev_id, body, summary, created_at, created_by_name FROM plan_revisions ORDER BY rev_id DESC LIMIT 1',
	).first<RevisionRow>();
	if (latest) return Response.json(latest);
	return Response.json({ rev_id: 0, body: await defaultBody(env), summary: '', created_at: null, created_by_name: '' });
}

/**
 * 保存（新しい版の追加）。画面が編集を始めた時点の版番号（base_rev_id）が現在の最新版と一致する場合だけ追加する。
 * 判定と追加は1つの INSERT 文で行う（読んでから書くまでの間に他の管理者が保存しても、両方が通ることはない）。
 */
export async function savePlan(request: Request, env: PlansEnv, user: SessionUser): Promise<Response> {
	const input = await request
		.json<{ base_rev_id?: unknown; body?: unknown; summary?: unknown }>()
		.catch(() => ({}) as { base_rev_id?: unknown; body?: unknown; summary?: unknown });
	const baseRevId = Number(input.base_rev_id);
	const body = typeof input.body === 'string' ? input.body : null;
	const summary = typeof input.summary === 'string' ? input.summary.trim() : '';

	if (!Number.isInteger(baseRevId) || baseRevId < 0 || body === null) {
		return Response.json({ error: 'base_rev_id, body を指定してください' }, { status: 400 });
	}
	if (body.length > MAX_BODY_CHARS) {
		return Response.json({ error: `本文が長すぎます（${MAX_BODY_CHARS.toLocaleString('ja-JP')}文字まで）` }, { status: 400 });
	}
	if (!summary) return Response.json({ error: '変更内容の要約を入力してください' }, { status: 400 });
	if (summary.length > MAX_SUMMARY_CHARS) {
		return Response.json({ error: `要約は${MAX_SUMMARY_CHARS}文字以内にしてください` }, { status: 400 });
	}

	const now = new Date().toISOString();
	const result = await env.DB.prepare(
		`INSERT INTO plan_revisions (body, summary, created_at, created_by_id, created_by_name)
		 SELECT ?, ?, ?, ?, ?
		 WHERE (SELECT COALESCE(MAX(rev_id), 0) FROM plan_revisions) = ?`,
	)
		.bind(body, summary, now, user.user_id, user.name, baseRevId)
		.run();

	if (result.meta.changes === 0) {
		const latest = await env.DB.prepare(
			'SELECT rev_id, created_by_name FROM plan_revisions ORDER BY rev_id DESC LIMIT 1',
		).first<{ rev_id: number; created_by_name: string }>();
		const who = latest?.created_by_name ? `${latest.created_by_name}さん` : '他の管理者';
		return Response.json(
			{ error: `${who}が先に保存しました（第${latest?.rev_id ?? '?'}版）`, conflict: true, latest_rev_id: latest?.rev_id ?? 0 },
			{ status: 409 },
		);
	}
	return Response.json({
		rev_id: result.meta.last_row_id,
		body,
		summary,
		created_at: now,
		created_by_name: user.name,
	});
}

export async function listRevisions(env: PlansEnv): Promise<Response> {
	const { results } = await env.DB.prepare(
		'SELECT rev_id, summary, created_at, created_by_name FROM plan_revisions ORDER BY rev_id DESC',
	).all();
	return Response.json(results);
}

export async function getRevision(env: PlansEnv, revIdText: string): Promise<Response> {
	const revId = Number(revIdText);
	if (!Number.isInteger(revId) || revId <= 0) return Response.json({ error: '版番号が不正です' }, { status: 400 });
	const row = await env.DB.prepare(
		'SELECT rev_id, body, summary, created_at, created_by_name FROM plan_revisions WHERE rev_id = ?',
	)
		.bind(revId)
		.first<RevisionRow>();
	if (!row) return Response.json({ error: '指定された版が見つかりません' }, { status: 404 });
	return Response.json(row);
}

/** 画像・添付ファイルのアップロード（管理者のみ）。挿入用のMarkdown文字列を返す */
export async function uploadPlanFile(request: Request, env: PlansEnv, url: URL, user: SessionUser): Promise<Response> {
	const name = (url.searchParams.get('name') ?? '').trim();
	if (!name) return Response.json({ error: 'ファイル名がありません' }, { status: 400 });
	if (name.length > MAX_NAME_LENGTH) {
		return Response.json({ error: `ファイル名は${MAX_NAME_LENGTH}文字以内にしてください` }, { status: 400 });
	}
	// eslint-disable-next-line no-control-regex
	if (/[\/\\\u0000-\u001f\u007f]/.test(name)) {
		return Response.json({ error: 'ファイル名に使えない文字が含まれています' }, { status: 400 });
	}
	const contentType = ALLOWED_TYPES[extensionOf(name)];
	if (!contentType) {
		return Response.json(
			{ error: '画像（png・jpg・gif・webp）、PDF、Excel・Word・PowerPoint（xlsx・docx・pptx）、csv、txt だけアップロードできます' },
			{ status: 400 },
		);
	}

	const declaredLength = Number(request.headers.get('Content-Length') ?? '0');
	if (declaredLength > MAX_FILE_BYTES) {
		return Response.json({ error: 'ファイルが大きすぎます（20MBまで）' }, { status: 413 });
	}
	const body = new Uint8Array(await request.arrayBuffer());
	if (body.byteLength > MAX_FILE_BYTES) {
		return Response.json({ error: 'ファイルが大きすぎます（20MBまで）' }, { status: 413 });
	}
	if (body.byteLength === 0) return Response.json({ error: 'ファイルが空です' }, { status: 400 });

	const key = `${ASSET_PREFIX}${crypto.randomUUID()}/${name}`;
	await env.PLANS.put(key, body, {
		httpMetadata: { contentType },
		customMetadata: { uploaded_at: new Date().toISOString(), uploaded_by_name: user.name },
	});
	const label = escapeLinkText(name.replace(/\.[^.]+$/, ''));
	const markdown = contentType.startsWith('image/')
		? `![${label}](${fileUrl(key)})`
		: `[${escapeLinkText(name)}](${fileUrl(key)})`;
	return Response.json({ key, url: fileUrl(key), markdown });
}

function contentTypeOf(obj: R2Object, key: string): string {
	return obj.httpMetadata?.contentType || ALLOWED_TYPES[extensionOf(key)] || 'application/octet-stream';
}

function contentDisposition(key: string, contentType: string): string {
	// ブラウザで表示してよい形式は inline、それ以外は attachment。キーの最後の部分を保存時の名前にする。
	// 日本語名は filename* で渡し、古いブラウザ向けの filename には ASCII に置き換えた名前を入れる
	const name = key.split('/').pop() || 'file';
	const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
	const kind = INLINE_TYPES.has(contentType) ? 'inline' : 'attachment';
	return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function fileResponse(obj: R2ObjectBody, key: string): Response {
	const contentType = contentTypeOf(obj, key);
	return new Response(obj.body, {
		headers: {
			'content-type': contentType,
			'content-length': String(obj.size),
			'content-disposition': contentDisposition(key, contentType),
			'cache-control': 'private, no-store',
			'x-content-type-options': 'nosniff',
		},
	});
}

/** 認証付きでファイル本体を返す（画面が画像を表示するために取り込む） */
export async function getPlanFile(env: PlansEnv, encodedKey: string): Promise<Response> {
	const key = decodeKey(encodedKey);
	if (!key) return Response.json({ error: 'ファイル名が不正です' }, { status: 400 });
	const obj = await env.PLANS.get(key);
	if (!obj) return Response.json({ error: 'ファイルが見つかりません' }, { status: 404 });
	return fileResponse(obj, key);
}

// 署名の対象（キー・期限）。先頭の 'plan-file' はログイン用トークンの署名と区別するため
function linkMessage(key: string, exp: number): Uint8Array {
	return new TextEncoder().encode(`plan-file\n${key}\n${exp}`);
}

async function sign(env: PlansEnv, key: string, exp: number): Promise<string> {
	const hmac = await hmacKey(env.SESSION_SECRET);
	return toBase64Url(new Uint8Array(await crypto.subtle.sign('HMAC', hmac, linkMessage(key, exp))));
}

/** 添付ファイルを新しいタブで開くための、5分間だけ有効なURLを返す */
export async function createPlanFileLink(env: PlansEnv, encodedKey: string): Promise<Response> {
	const key = decodeKey(encodedKey);
	if (!key) return Response.json({ error: 'ファイル名が不正です' }, { status: 400 });
	if (!(await env.PLANS.head(key))) {
		return Response.json({ error: 'ファイルが見つかりません（削除された可能性があります）' }, { status: 404 });
	}
	const exp = Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS;
	const sig = await sign(env, key, exp);
	const params = new URLSearchParams({ exp: String(exp), sig });
	return Response.json({ url: `${fileUrl(key)}?${params}` });
}

/** 署名付きURL（createPlanFileLink が発行）からファイルを返す。Authorizationヘッダは見ない */
export async function servePlanFile(env: PlansEnv, encodedKey: string, url: URL): Promise<Response> {
	const forbidden = () =>
		new Response('リンクの有効期限が切れています。計画参照の画面からもう一度開いてください。', {
			status: 403,
			headers: { 'content-type': 'text/plain; charset=utf-8' },
		});

	const key = decodeKey(encodedKey);
	const exp = Number(url.searchParams.get('exp'));
	const sig = url.searchParams.get('sig') ?? '';
	if (!key || !Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) return forbidden();

	let sigBytes: Uint8Array;
	try {
		sigBytes = fromBase64Url(sig);
	} catch {
		return forbidden();
	}
	const hmac = await hmacKey(env.SESSION_SECRET);
	if (!(await crypto.subtle.verify('HMAC', hmac, sigBytes, linkMessage(key, exp)))) return forbidden();

	const obj = await env.PLANS.get(key);
	if (!obj) {
		return new Response('ファイルが見つかりません（削除された可能性があります）。', {
			status: 404,
			headers: { 'content-type': 'text/plain; charset=utf-8' },
		});
	}
	return fileResponse(obj, key);
}
