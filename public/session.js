// ログインセッションの読み書き（全ページ共通。各ページのスクリプトより先に読み込む）。
// ブラウザを閉じてもログインが続くよう localStorage に置く。有効期限は最終利用から24時間で、サーバーが
// 応答の X-Session-Token ヘッダで返す期限の延びたトークンに置き換えていく（worker/auth.ts）。
// localStorage は全タブで共通なので、別のタブでログアウトした・別の人がログインした後の古いタブが、
// 保存中のセッションを復活・上書き・削除しないようにしている。
const SESSION_KEY = 'bm_posting_session';
// 地図の表示状態（チェックボックス・地図の位置等）。こちらはタブごとの状態なので sessionStorage に置く（app.js）
const UI_STATE_KEY = 'bm_posting_ui_state';

/** 保存中のセッション（{ token, user }）。なければnull */
function readStoredSession() {
	try {
		const stored = JSON.parse(localStorage.getItem(SESSION_KEY));
		return stored?.token && stored.user ? stored : null;
	} catch {
		return null;
	}
}

/** ログイン中のセッションを返す。未ログインならログイン画面へ移動し、例外で以降の処理を止める */
function requireSession() {
	const stored = readStoredSession();
	if (!stored) {
		location.href = '/login.html';
		throw new Error('not authenticated');
	}
	return stored;
}

/** 送信に使うトークン。別のタブで期限が延びていればそちらを使う */
function currentToken(session) {
	const stored = readStoredSession();
	if (stored?.user.user_id === session.user.user_id) session.token = stored.token;
	return session.token;
}

function tokenExpiry(token) {
	try {
		const payload = atob(token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'));
		return Number(payload.match(/"exp":(\d+)/)?.[1] ?? 0);
	} catch {
		return 0;
	}
}

/** 応答に期限の延びたトークンがあれば保存する */
function saveRenewedToken(session, res) {
	const token = res.headers.get('X-Session-Token');
	if (!token) return;
	const stored = readStoredSession();
	if (stored?.user.user_id !== session.user.user_id) return;
	if (tokenExpiry(token) <= tokenExpiry(stored.token)) return; // 応答の順序が前後しても期限を縮めない
	session.token = token;
	try {
		localStorage.setItem(SESSION_KEY, JSON.stringify({ ...stored, token }));
	} catch {
		// 保存できなくても、このページの間は新しいトークンで続けられる
	}
}

/** 401のとき: 送ったトークンが保存中のものなら削除して、ログイン画面へ移動する */
function handleUnauthorized(sentToken) {
	if (readStoredSession()?.token === sentToken) localStorage.removeItem(SESSION_KEY);
	location.href = '/login.html';
}
