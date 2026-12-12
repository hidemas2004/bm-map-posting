const session = requireSession();
if (session.user.role !== '管理者') {
	location.href = '/';
	throw new Error('forbidden');
}

// エラー時も呼び出し側が必ず `(await res.json()).error` で理由を表示できるよう、
// 通信失敗・JSONでない応答（Cloudflare側のエラーページ等）をJSONのエラー応答に置き換えて返す。
function jsonErrorResponse(message, status) {
	return new Response(JSON.stringify({ error: message }), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
}

async function apiFetch(path, options = {}) {
	const token = currentToken(session);
	let res;
	try {
		res = await fetch(path, {
			...options,
			headers: {
				...(options.headers || {}),
				Authorization: `Bearer ${token}`,
			},
		});
	} catch {
		return jsonErrorResponse('通信に失敗しました。電波の良い場所でもう一度お試しください。', 503);
	}
	if (res.status === 401) {
		handleUnauthorized(token);
		throw new Error('unauthorized');
	}
	saveRenewedToken(session, res);
	if (!res.ok && !(res.headers.get('Content-Type') ?? '').includes('application/json')) {
		return jsonErrorResponse(`サーバーでエラーが発生したため、処理できませんでした（HTTP ${res.status}）`, res.status);
	}
	return res;
}

function addCell(row, text, className) {
	const cell = document.createElement('td');
	cell.textContent = text;
	if (className) cell.className = className;
	row.appendChild(cell);
	return cell;
}

function addRowActions(tr, u) {
	const actions = addCell(tr, '', 'row-actions');
	const edit = document.createElement('button');
	edit.type = 'button';
	edit.className = 'button-secondary';
	edit.textContent = '修正';
	edit.addEventListener('click', () => openModal(u));
	const del = document.createElement('button');
	del.type = 'button';
	del.className = 'button-danger-outline';
	del.textContent = '削除';
	del.addEventListener('click', () => deleteUser(u));
	actions.append(edit, del);
}

async function loadUsers() {
	const res = await apiFetch('/api/users');
	const users = await res.json();
	const tbody = document.getElementById('users-tbody');
	tbody.innerHTML = '';

	if (users.length === 0) {
		tbody.innerHTML = '<tr><td colspan="5" class="empty-row">ユーザーがいません</td></tr>';
	} else {
		for (const u of users) {
			const tr = document.createElement('tr');
			addCell(tr, u.user_id, 'id-col');
			addCell(tr, u.name, 'name-col');
			addCell(tr, u.role, 'center');
			addCell(tr, u.active ? '可' : '不可', 'center');
			addRowActions(tr, u);
			tbody.appendChild(tr);
		}
	}
	document.getElementById('user-count').textContent = `${users.length}件`;
}

document.getElementById('csv-download-button').addEventListener('click', async () => {
	const res = await apiFetch('/api/users/export');
	const blob = await res.blob();
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = 'users.csv';
	a.click();
	URL.revokeObjectURL(url);
});

document.getElementById('import-button').addEventListener('click', async () => {
	const fileInput = document.getElementById('import-file');
	const errorEl = document.getElementById('import-error');
	const successEl = document.getElementById('import-success');
	errorEl.textContent = '';
	successEl.textContent = '';

	const file = fileInput.files[0];
	if (!file) {
		errorEl.textContent = 'CSVファイルを選択してください';
		return;
	}

	const text = await file.text();
	const res = await apiFetch('/api/users/import', {
		method: 'POST',
		headers: { 'Content-Type': 'text/csv' },
		body: text,
	});
	const data = await res.json();
	if (!res.ok) {
		errorEl.textContent = data.error ?? 'インポートに失敗しました';
		return;
	}
	successEl.textContent = `${data.imported}件のユーザーを反映しました`;
	fileInput.value = '';
	await loadUsers();
});

// ---- 明細単位の追加・修正 ----

/** 修正中のユーザー。追加のときは null */
let editing = null;

function openModal(u) {
	editing = u;
	document.getElementById('user-modal-title').textContent = u ? 'ユーザーを修正' : 'ユーザーを追加';
	// user_id は修正のときだけ表示する（追加では保存時に自動で割り当て、保存後に知らせる）
	document.getElementById('user-id-field').style.display = u ? '' : 'none';
	document.getElementById('user-id').value = u?.user_id ?? '';
	document.getElementById('user-name').value = u?.name ?? '';
	document.getElementById('user-role').value = u?.role ?? '一般';
	document.getElementById('user-passphrase').value = '';
	// 合言葉を空欄にすると変更しないのは修正のときだけ。ログイン可否も修正のときだけ（追加は常にログイン可）
	document.getElementById('user-passphrase-hint').style.display = u ? '' : 'none';
	document.getElementById('user-active-field').style.display = u ? '' : 'none';
	document.getElementById('user-active').value = u && !u.active ? '0' : '1';
	document.getElementById('user-error').textContent = '';
	document.getElementById('user-submit').disabled = false;
	document.getElementById('user-modal').classList.add('show');
	document.getElementById('user-name').focus();
}

function closeModal() {
	document.getElementById('user-modal').classList.remove('show');
}

document.getElementById('add-user-button').addEventListener('click', () => openModal(null));
document.getElementById('user-cancel').addEventListener('click', closeModal);

document.getElementById('user-submit').addEventListener('click', async () => {
	const error = document.getElementById('user-error');
	const name = document.getElementById('user-name').value.trim();
	const role = document.getElementById('user-role').value;
	const passphrase = document.getElementById('user-passphrase').value.trim();
	const active = Number(document.getElementById('user-active').value);
	if (!name) {
		error.textContent = '氏名を入力してください';
		return;
	}
	if (!editing && !passphrase) {
		error.textContent = '合言葉を入力してください';
		return;
	}
	if (editing && !confirm(`ユーザー「${editing.name}（${editing.user_id}）」を修正しますか？`)) return;
	error.textContent = '';
	const submit = document.getElementById('user-submit');
	submit.disabled = true; // 二重送信を防ぐ
	const res = await apiFetch(editing ? `/api/users/${encodeURIComponent(editing.user_id)}` : '/api/users', {
		method: editing ? 'PUT' : 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(editing ? { name, role, passphrase, active } : { name, role, passphrase }),
	});
	const data = await res.json();
	if (!res.ok) {
		submit.disabled = false;
		error.textContent = data.error ?? '保存に失敗しました';
		return;
	}
	closeModal();
	if (!editing) alert(`「${name}」をユーザーID ${data.user_id} で追加しました`);
	loadUsers();
});

// ---- 削除（担当・記録などで使われているユーザーはサーバー側で断る） ----

async function deleteUser(u) {
	if (!confirm(`ユーザー「${u.name}（${u.user_id}）」を削除しますか？`)) return;
	const res = await apiFetch(`/api/users/${encodeURIComponent(u.user_id)}`, { method: 'DELETE' });
	const data = await res.json();
	if (!res.ok) {
		alert(data.error ?? '削除に失敗しました');
	}
	loadUsers();
}

loadUsers();
