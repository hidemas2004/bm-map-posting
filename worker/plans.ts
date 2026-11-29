/**
 * 計画資料（PDF）の保管・参照（メニュー「計画参照」、public/plans.html）。
 * 本体は地域ごとの R2 バケット（wrangler.jsonc の各envの r2_buckets、binding: PLANS）に、
 * ファイル名そのものをキーとして置く。アップロードした人・日時は customMetadata に持つ（D1は使わない）。
 *
 * ブラウザで直接開く（参照）・保存する（ダウンロード）ときは Authorization ヘッダを付けられないため、
 * ログイン済みのAPI（POST /api/plans/<名前>/link）で5分間だけ有効な署名付きURLを発行し、
 * 署名を確かめたうえで GET /plans/file/<名前> から返す。署名鍵は SESSION_SECRET（worker/auth.ts と共通）。
 */
import { fromBase64Url, hmacKey, toBase64Url, type SessionUser } from './auth';

export interface PlansEnv {
	PLANS: R2Bucket;
	SESSION_SECRET: string;
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_NAME_LENGTH = 200;
const LINK_TTL_SECONDS = 5 * 60;

/** ファイル名として使えるかを確かめ、前後の空白を除いた名前を返す（使えなければエラー文言） */
export function normalizePlanName(raw: string): { name: string } | { error: string } {
	const name = raw.trim();
	if (!name) return { error: 'ファイル名がありません' };
	if (name.length > MAX_NAME_LENGTH) return { error: `ファイル名は${MAX_NAME_LENGTH}文字以内にしてください` };
	// eslint-disable-next-line no-control-regex
	if (/[\/\\\u0000-\u001f\u007f]/.test(name)) return { error: 'ファイル名に使えない文字が含まれています' };
	if (!/\.pdf$/i.test(name)) return { error: 'PDFファイル（.pdf）だけアップロードできます' };
	return { name };
}

function decodeName(encoded: string): string | null {
	try {
		return decodeURIComponent(encoded);
	} catch {
		return null;
	}
}

export async function listPlans(env: PlansEnv): Promise<Response> {
	const files: { name: string; size: number; uploaded_at: string; uploaded_by_name: string | null }[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.PLANS.list({ cursor, include: ['customMetadata'] });
		for (const obj of page.objects) {
			files.push({
				name: obj.key,
				size: obj.size,
				uploaded_at: obj.customMetadata?.uploaded_at ?? obj.uploaded.toISOString(),
				uploaded_by_name: obj.customMetadata?.uploaded_by_name ?? null,
			});
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	files.sort((a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true }));
	return Response.json(files);
}

export async function uploadPlan(
	request: Request,
	env: PlansEnv,
	encodedName: string,
	overwrite: boolean,
	user: SessionUser,
): Promise<Response> {
	const decoded = decodeName(encodedName);
	const checked = normalizePlanName(decoded ?? '');
	if ('error' in checked) return Response.json({ error: checked.error }, { status: 400 });
	const { name } = checked;

	const declaredLength = Number(request.headers.get('Content-Length') ?? '0');
	if (declaredLength > MAX_FILE_BYTES) {
		return Response.json({ error: 'ファイルが大きすぎます（50MBまで）' }, { status: 413 });
	}
	const body = new Uint8Array(await request.arrayBuffer());
	if (body.byteLength > MAX_FILE_BYTES) {
		return Response.json({ error: 'ファイルが大きすぎます（50MBまで）' }, { status: 413 });
	}
	if (new TextDecoder().decode(body.subarray(0, 5)) !== '%PDF-') {
		return Response.json({ error: 'PDFファイルではありません' }, { status: 400 });
	}

	if (!overwrite && (await env.PLANS.head(name))) {
		return Response.json({ error: '同じ名前のファイルがあります', exists: true }, { status: 409 });
	}

	await env.PLANS.put(name, body, {
		httpMetadata: { contentType: 'application/pdf' },
		customMetadata: { uploaded_at: new Date().toISOString(), uploaded_by_name: user.name },
	});
	return Response.json({ ok: true, name });
}

export async function deletePlan(env: PlansEnv, encodedName: string): Promise<Response> {
	const name = decodeName(encodedName);
	if (!name) return Response.json({ error: 'ファイル名が不正です' }, { status: 400 });
	await env.PLANS.delete(name);
	return Response.json({ ok: true });
}

// 署名の対象（ファイル名・期限・参照かダウンロードか）。先頭の 'plan-file' はログイン用トークンの署名と区別するため
function linkMessage(name: string, exp: number, download: boolean): Uint8Array {
	return new TextEncoder().encode(`plan-file\n${name}\n${exp}\n${download ? 1 : 0}`);
}

async function sign(env: PlansEnv, name: string, exp: number, download: boolean): Promise<string> {
	const key = await hmacKey(env.SESSION_SECRET);
	return toBase64Url(new Uint8Array(await crypto.subtle.sign('HMAC', key, linkMessage(name, exp, download))));
}

/** 参照・ダウンロード用の、5分間だけ有効なURLを返す */
export async function createPlanLink(env: PlansEnv, encodedName: string, download: boolean): Promise<Response> {
	const name = decodeName(encodedName);
	if (!name) return Response.json({ error: 'ファイル名が不正です' }, { status: 400 });
	if (!(await env.PLANS.head(name))) {
		return Response.json({ error: 'ファイルが見つかりません（削除された可能性があります）' }, { status: 404 });
	}
	const exp = Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS;
	const sig = await sign(env, name, exp, download);
	const params = new URLSearchParams({ exp: String(exp), dl: download ? '1' : '0', sig });
	return Response.json({ url: `/plans/file/${encodeURIComponent(name)}?${params}` });
}

function contentDisposition(name: string, download: boolean): string {
	// 日本語名は filename* で渡し、古いブラウザ向けの filename には ASCII に置き換えた名前を入れる
	const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
	return `${download ? 'attachment' : 'inline'}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** 署名付きURL（createPlanLink が発行）からPDFを返す。Authorizationヘッダは見ない */
export async function servePlanFile(env: PlansEnv, encodedName: string, url: URL): Promise<Response> {
	const forbidden = () =>
		new Response('リンクの有効期限が切れています。計画参照の画面からもう一度開いてください。', {
			status: 403,
			headers: { 'content-type': 'text/plain; charset=utf-8' },
		});

	const name = decodeName(encodedName);
	const exp = Number(url.searchParams.get('exp'));
	const download = url.searchParams.get('dl') === '1';
	const sig = url.searchParams.get('sig') ?? '';
	if (!name || !Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) return forbidden();

	let sigBytes: Uint8Array;
	try {
		sigBytes = fromBase64Url(sig);
	} catch {
		return forbidden();
	}
	const key = await hmacKey(env.SESSION_SECRET);
	if (!(await crypto.subtle.verify('HMAC', key, sigBytes, linkMessage(name, exp, download)))) return forbidden();

	const obj = await env.PLANS.get(name);
	if (!obj) {
		return new Response('ファイルが見つかりません（削除された可能性があります）。', {
			status: 404,
			headers: { 'content-type': 'text/plain; charset=utf-8' },
		});
	}
	return new Response(obj.body, {
		headers: {
			'content-type': 'application/pdf',
			'content-length': String(obj.size),
			'content-disposition': contentDisposition(name, download),
			'cache-control': 'private, no-store',
			'x-content-type-options': 'nosniff',
		},
	});
}
