/**
 * ユーザーマスタ（D1 の users テーブル）を使った認証ロジック。
 * ユーザーID+合言葉を照合し、成功時はHMAC署名付きの自己完結型トークンを発行する
 * （セッションストアを持たず、Workerはステートレスに検証するだけでよい）。
 * 将来 bm-map-streetad との統合や認証方式変更に備え、認証ロジックはこのファイルに分離してある。
 */

export interface AuthEnv {
	DB: D1Database;
	SESSION_SECRET: string;
}

export interface SessionUser {
	user_id: string;
	name: string;
	role: '管理者' | '一般';
}

interface TokenPayload extends SessionUser {
	exp: number; // UNIX秒
}

// ログインの有効期限は「最終利用から24時間」。利用（認証付きAPIの呼び出し）のたびに期限の延びたトークンを
// 再発行して延長する（renewSession）。ただし発行から RENEW_INTERVAL_SECONDS 以内は再発行を省く（D1の読み取り
// 節約）ので、その分を足して、最終利用から24時間は必ず有効になるようにする。
const RENEW_INTERVAL_SECONDS = 5 * 60;
const TOKEN_TTL_SECONDS = 24 * 60 * 60 + RENEW_INTERVAL_SECONDS;

export function toBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array {
	const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
	const binary = atob(padded);
	return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export async function hmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
		'sign',
		'verify',
	]);
}

async function issueToken(user: SessionUser, secret: string): Promise<string> {
	const payload: TokenPayload = { ...user, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS };
	const payloadPart = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
	const key = await hmacKey(secret);
	const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadPart));
	return `${payloadPart}.${toBase64Url(new Uint8Array(signature))}`;
}

async function verifyToken(token: string, secret: string): Promise<TokenPayload | null> {
	const [payloadPart, signaturePart] = token.split('.');
	if (!payloadPart || !signaturePart) return null;

	let signature: Uint8Array;
	try {
		signature = fromBase64Url(signaturePart);
	} catch {
		return null; // base64として読めない壊れたトークン
	}

	const key = await hmacKey(secret);
	const valid = await crypto.subtle.verify(
		'HMAC',
		key,
		signature,
		new TextEncoder().encode(payloadPart),
	);
	if (!valid) return null;

	let payload: TokenPayload;
	try {
		payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadPart)));
	} catch {
		return null;
	}
	if (payload.exp < Math.floor(Date.now() / 1000)) return null;

	return payload;
}

export async function handleLogin(request: Request, env: AuthEnv): Promise<Response> {
	let body: { user_id?: string; passphrase?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: 'リクエストの形式が不正です' }, { status: 400 });
	}
	const userId = String(body.user_id ?? '');
	const passphrase = String(body.passphrase ?? '');
	if (!userId || !passphrase) {
		return Response.json({ error: 'ユーザーIDと合言葉を入力してください' }, { status: 400 });
	}

	const row = await env.DB.prepare(
		'SELECT user_id, name, passphrase, role FROM users WHERE user_id = ? AND active = 1',
	)
		.bind(userId)
		.first<{ user_id: string; name: string; passphrase: string; role: '管理者' | '一般' }>();

	if (!row || row.passphrase !== passphrase) {
		return Response.json({ error: 'ユーザーIDまたは合言葉が違います' }, { status: 401 });
	}

	const user: SessionUser = { user_id: row.user_id, name: row.name, role: row.role };
	const token = await issueToken(user, env.SESSION_SECRET);
	return Response.json({ token, user });
}

/** Authorization: Bearer <token> ヘッダを検証し、ログイン中ユーザーを返す。未認証ならnull。 */
export async function requireAuth(request: Request, env: AuthEnv): Promise<SessionUser | null> {
	const payload = await verifyRequest(request, env);
	return payload && { user_id: payload.user_id, name: payload.name, role: payload.role };
}

async function verifyRequest(request: Request, env: AuthEnv): Promise<TokenPayload | null> {
	const header = request.headers.get('Authorization') ?? '';
	const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
	if (!token) return null;
	return verifyToken(token, env.SESSION_SECRET);
}

/**
 * 利用のたびに呼び、必要なら期限を延ばしたトークンを返す（延長不要・未認証なら null）。
 * 延長し続けると、ログイン不可にした人や権限を変えた人が古いトークンのまま使えてしまうので、
 * 再発行の前にユーザーマスタを確認し、変わっていれば 'revoked' を返す（再ログインさせる）。
 */
export async function renewSession(request: Request, env: AuthEnv): Promise<string | 'revoked' | null> {
	const payload = await verifyRequest(request, env);
	if (!payload) return null;
	const issuedAt = payload.exp - TOKEN_TTL_SECONDS;
	if (Math.floor(Date.now() / 1000) - issuedAt < RENEW_INTERVAL_SECONDS) return null;

	let row: SessionUser | null;
	try {
		row = await env.DB.prepare('SELECT user_id, name, role FROM users WHERE user_id = ? AND active = 1')
			.bind(payload.user_id)
			.first<SessionUser>();
	} catch (e) {
		// D1の上限超過など。延長できないだけで、本来の処理（とそのエラー表示）は続ける
		console.error(e);
		return null;
	}
	if (!row || row.name !== payload.name || row.role !== payload.role) return 'revoked';
	return issueToken(row, env.SESSION_SECRET);
}

/** 管理者専用エンドポイント用。管理者でなければnullを返す。 */
export async function requireAdmin(request: Request, env: AuthEnv): Promise<SessionUser | null> {
	const user = await requireAuth(request, env);
	if (!user || user.role !== '管理者') return null;
	return user;
}
