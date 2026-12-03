const SESSION_KEY = 'bm_posting_session';

const sessionRaw = sessionStorage.getItem(SESSION_KEY);
if (!sessionRaw) {
	location.href = '/login.html';
	throw new Error('not authenticated');
}
const session = JSON.parse(sessionRaw);
// 倉庫の追加・修正・削除は管理者だけ（サーバー側でも確認する）
if (session.user.role !== '管理者') {
	location.href = '/flyers.html';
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
	let res;
	try {
		res = await fetch(path, {
			...options,
			headers: {
				...(options.headers || {}),
				Authorization: `Bearer ${session.token}`,
			},
		});
	} catch {
		return jsonErrorResponse('通信に失敗しました。電波の良い場所でもう一度お試しください。', 503);
	}
	if (res.status === 401) {
		sessionStorage.removeItem(SESSION_KEY);
		location.href = '/login.html';
		throw new Error('unauthorized');
	}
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

function showMessage(message) {
	const tbody = document.getElementById('warehouse-tbody');
	tbody.innerHTML = '';
	const tr = document.createElement('tr');
	const td = addCell(tr, message, 'empty-row');
	td.colSpan = 3;
	tbody.appendChild(tr);
}

function buildRow(w) {
	const tr = document.createElement('tr');
	addCell(tr, w.name, 'first-col');

	const linkCell = addCell(tr, '', 'url-cell');
	if (w.map_url) {
		const a = document.createElement('a');
		a.href = w.map_url;
		a.target = '_blank';
		a.rel = 'noopener noreferrer';
		a.textContent = w.map_url;
		linkCell.appendChild(a);
	} else {
		linkCell.textContent = '-';
	}

	const actions = addCell(tr, '', 'row-actions');
	const edit = document.createElement('button');
	edit.type = 'button';
	edit.className = 'button-secondary';
	edit.textContent = '修正';
	edit.addEventListener('click', () => openModal(w));
	const del = document.createElement('button');
	del.type = 'button';
	del.className = 'button-danger-outline';
	del.textContent = '削除';
	del.addEventListener('click', () => deleteWarehouse(w));
	actions.append(edit, del);
	return tr;
}

async function loadWarehouses() {
	const res = await apiFetch('/api/flyer-warehouses');
	const data = await res.json();
	if (!res.ok) {
		showMessage(data.error ?? '倉庫の取得に失敗しました');
		return;
	}
	if (data.length === 0) {
		showMessage('倉庫がありません。「倉庫を追加」から登録してください');
		return;
	}
	const tbody = document.getElementById('warehouse-tbody');
	tbody.innerHTML = '';
	for (const w of data) tbody.appendChild(buildRow(w));
}

// ---- 追加・修正 ----

/** 修正中の倉庫。追加のときは null */
let editing = null;

function openModal(w) {
	editing = w;
	document.getElementById('warehouse-modal-title').textContent = w ? '倉庫を修正' : '倉庫を追加';
	document.getElementById('warehouse-name').value = w?.name ?? '';
	document.getElementById('warehouse-map-url').value = w?.map_url ?? '';
	document.getElementById('warehouse-error').textContent = '';
	document.getElementById('warehouse-submit').disabled = false;
	document.getElementById('warehouse-modal').classList.add('show');
	document.getElementById('warehouse-name').focus();
}

function closeModal() {
	document.getElementById('warehouse-modal').classList.remove('show');
}

document.getElementById('add-warehouse-button').addEventListener('click', () => openModal(null));
document.getElementById('warehouse-cancel').addEventListener('click', closeModal);

document.getElementById('warehouse-submit').addEventListener('click', async () => {
	const error = document.getElementById('warehouse-error');
	const name = document.getElementById('warehouse-name').value.trim();
	const mapUrl = document.getElementById('warehouse-map-url').value.trim();
	if (!name) {
		error.textContent = '倉庫名称を入力してください';
		return;
	}
	error.textContent = '';
	const submit = document.getElementById('warehouse-submit');
	submit.disabled = true; // 二重送信を防ぐ
	const res = await apiFetch(editing ? `/api/flyer-warehouses/${editing.warehouse_id}` : '/api/flyer-warehouses', {
		method: editing ? 'PUT' : 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ name, map_url: mapUrl }),
	});
	const data = await res.json();
	if (!res.ok) {
		submit.disabled = false;
		error.textContent = data.error ?? '保存に失敗しました';
		return;
	}
	closeModal();
	loadWarehouses();
});

// ---- 削除（一覧から消すだけで、入出庫の履歴はデータベースに残る） ----

async function deleteWarehouse(w) {
	if (!confirm(`倉庫「${w.name}」を削除しますか？\n（ビラ管理の一覧から消えます。入出庫の履歴は残ります）`)) return;
	const res = await apiFetch(`/api/flyer-warehouses/${w.warehouse_id}`, { method: 'DELETE' });
	const data = await res.json();
	if (!res.ok) {
		alert(data.error ?? '削除に失敗しました');
	}
	loadWarehouses();
}

loadWarehouses();
