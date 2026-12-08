// ログイン中ならそのまま地図へ（期限切れのセッションは、地図側の401で削除されてここへ戻る）
if (readStoredSession()) location.replace('/');

// 前回ログインしたユーザーID（次回ログイン画面で自動選択する。秘密情報ではないのでlocalStorageに置く）。
// 合言葉はアプリでは保存せず、ブラウザのパスワード保存機能に任せる（#username と #passphrase の組で保存される）
const LAST_USER_KEY = 'bm_posting_last_user_id';

const select = document.getElementById('user-id');
const usernameInput = document.getElementById('username');
const passphraseInput = document.getElementById('passphrase');

function readLastUserId() {
	try {
		return localStorage.getItem(LAST_USER_KEY);
	} catch {
		return null;
	}
}

function saveLastUserId(userId) {
	try {
		localStorage.setItem(LAST_USER_KEY, userId);
	} catch {
		// プライベートモード等で保存できなくてもログイン自体は続行する
	}
}

function hasOption(userId) {
	return !!userId && [...select.options].some((o) => o.value === userId && !o.disabled);
}

// 選択肢にあるユーザーIDなら選択し、ブラウザ向けのユーザー名欄も同じ値にする
function selectUser(userId) {
	if (!hasOption(userId)) return false;
	select.value = userId;
	usernameInput.value = userId;
	return true;
}

async function loadActiveUsers() {
	try {
		const res = await fetch('/api/users/active');
		const users = await res.json();
		for (const u of users) {
			const option = document.createElement('option');
			option.value = u.user_id;
			option.textContent = `${u.name}（${u.user_id}）`;
			select.appendChild(option);
		}
	} catch {
		document.getElementById('error-message').textContent = 'ユーザー一覧の取得に失敗しました';
		return;
	}
	// ブラウザが自動入力したユーザー名を優先し、なければ前回ログインしたユーザーIDを選ぶ
	// （無効化されて一覧にないユーザーIDは選ばない）
	if (selectUser(usernameInput.value) || selectUser(readLastUserId())) {
		passphraseInput.focus();
	}
}

function showError(message) {
	document.getElementById('error-message').textContent = message;
}

select.addEventListener('change', () => {
	usernameInput.value = select.value;
});

// ブラウザの自動入力はユーザー一覧の取得より後に起きることもあるので、その時点で選択を合わせる
for (const type of ['input', 'change']) {
	usernameInput.addEventListener(type, () => {
		selectUser(usernameInput.value);
	});
}

document.getElementById('login-form').addEventListener('submit', async (event) => {
	event.preventDefault();
	showError('');
	const userId = select.value;
	const passphrase = passphraseInput.value;
	// ブラウザが保存する「ユーザー名」を選択中のユーザーIDに確実に揃える
	usernameInput.value = userId;
	const button = event.target.querySelector('button');
	button.disabled = true;

	try {
		const res = await fetch('/api/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ user_id: userId, passphrase }),
		});
		const data = await res.json();
		if (!res.ok) {
			showError(data.error ?? 'ログインに失敗しました');
			button.disabled = false;
			return;
		}
		localStorage.setItem(SESSION_KEY, JSON.stringify(data));
		// 別の人がログインしたら、前の人の地図の表示状態は引き継がない
		if (readLastUserId() !== userId) sessionStorage.removeItem(UI_STATE_KEY);
		saveLastUserId(userId);
		location.href = '/';
	} catch {
		showError('通信に失敗しました');
		button.disabled = false;
	}
});

loadActiveUsers();
