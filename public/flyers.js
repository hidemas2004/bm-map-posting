const SESSION_KEY = 'bm_posting_session';

const sessionRaw = sessionStorage.getItem(SESSION_KEY);
if (!sessionRaw) {
	location.href = '/login.html';
	throw new Error('not authenticated');
}
const session = JSON.parse(sessionRaw);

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

// 倉庫の追加・修正・削除（倉庫管理）は管理者だけ
if (session.user.role === '管理者') {
	document.getElementById('flyers-toolbar').style.display = '';
}

function formatNumber(n) {
	return n.toLocaleString('ja-JP');
}

/** サーバーが保存するUTCのISO日時を、日本時間の日付（YY-MM-DD。横幅を節約するため年は下2桁）と時刻（HH:MM）にする */
function toJstParts(iso) {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return { date: '-', time: '-' };
	const s = new Date(d.getTime() + 9 * 60 * 60 * 1000).toISOString();
	return { date: s.slice(2, 10), time: s.slice(11, 16) };
}

function addCell(row, text, className) {
	const cell = document.createElement('td');
	cell.textContent = text;
	if (className) cell.className = className;
	row.appendChild(cell);
	return cell;
}

function showMessage(tbody, colSpan, message) {
	tbody.innerHTML = '';
	const tr = document.createElement('tr');
	const td = addCell(tr, message, 'empty-row');
	td.colSpan = colSpan;
	tbody.appendChild(tr);
}

function openModal(id) {
	document.getElementById(id).classList.add('show');
}

function closeModal(id) {
	document.getElementById(id).classList.remove('show');
}

// ---- 倉庫一覧 ----

function buildWarehouseRow(w) {
	const tr = document.createElement('tr');
	addCell(tr, w.name, 'first-col');

	addCell(tr, `${formatNumber(w.stock)}枚`, 'num stock');

	const actions = addCell(tr, '', 'row-actions');
	const update = document.createElement('button');
	update.type = 'button';
	update.className = 'button-danger';
	update.textContent = '更新';
	update.addEventListener('click', () => openTxModal(w));
	const history = document.createElement('button');
	history.type = 'button';
	history.className = 'button-secondary';
	history.textContent = '履歴照会';
	history.addEventListener('click', () => openHistoryModal(w));
	// [場所]: 登録された Google マップのリンクを新しいタブで開く。リンクが未登録ならグレーの押せないボタンにする
	let place;
	if (w.map_url) {
		place = document.createElement('a');
		place.className = 'button-secondary';
		place.href = w.map_url;
		place.target = '_blank';
		place.rel = 'noopener noreferrer';
	} else {
		place = document.createElement('button');
		place.type = 'button';
		place.className = 'button-secondary';
		place.disabled = true;
		place.title = '場所が登録されていません';
	}
	place.textContent = '場所';
	actions.append(update, place, history);
	return tr;
}

async function loadWarehouses() {
	const tbody = document.getElementById('warehouse-tbody');
	const res = await apiFetch('/api/flyer-warehouses');
	const data = await res.json();
	if (!res.ok) {
		showMessage(tbody, 3, data.error ?? '倉庫の取得に失敗しました');
		return;
	}
	if (data.length === 0) {
		showMessage(tbody, 3, session.user.role === '管理者' ? '倉庫がありません。「倉庫管理」から追加してください' : '倉庫がありません');
		return;
	}
	tbody.innerHTML = '';
	for (const w of data) tbody.appendChild(buildWarehouseRow(w));
}

// ---- 入庫・出庫の更新 ----

let txWarehouse = null;
let txKind = null;

function setTxKind(kind) {
	txKind = kind;
	for (const b of document.querySelectorAll('#tx-modal .toggle-button')) {
		b.setAttribute('aria-pressed', String(b.dataset.kind === kind));
	}
}

function openTxModal(w) {
	txWarehouse = w;
	document.getElementById('tx-title').textContent = `${w.name}（在庫 ${formatNumber(w.stock)}枚）`;
	setTxKind(null);
	document.getElementById('tx-quantity').value = '';
	document.getElementById('tx-memo').value = '';
	document.getElementById('tx-error').textContent = '';
	document.getElementById('tx-submit').disabled = false;
	openModal('tx-modal');
}

for (const b of document.querySelectorAll('#tx-modal .toggle-button')) {
	b.addEventListener('click', () => setTxKind(b.dataset.kind));
}

document.getElementById('tx-cancel').addEventListener('click', () => closeModal('tx-modal'));

document.getElementById('tx-submit').addEventListener('click', async () => {
	const error = document.getElementById('tx-error');
	const quantityText = document.getElementById('tx-quantity').value.trim();
	const quantity = Number(quantityText);
	if (!txKind) {
		error.textContent = '入庫か出庫かを選んでください';
		return;
	}
	if (!quantityText || !Number.isInteger(quantity) || quantity < 1) {
		error.textContent = '枚数は1以上の整数で入力してください';
		return;
	}
	if (txKind === 'out' && quantity > txWarehouse.stock) {
		error.textContent = `在庫（${formatNumber(txWarehouse.stock)}枚）より多くは出庫できません`;
		return;
	}
	error.textContent = '';
	const submit = document.getElementById('tx-submit');
	submit.disabled = true; // 二重送信を防ぐ
	const res = await apiFetch(`/api/flyer-warehouses/${txWarehouse.warehouse_id}/transactions`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ kind: txKind, quantity, memo: document.getElementById('tx-memo').value }),
	});
	const data = await res.json();
	if (!res.ok) {
		submit.disabled = false;
		error.textContent = data.error ?? '更新に失敗しました';
		// 他の人の出庫で在庫が変わっていた場合に備え、表示中の在庫を最新にする
		if (typeof data.stock === 'number') {
			txWarehouse.stock = data.stock;
			document.getElementById('tx-title').textContent = `${txWarehouse.name}（在庫 ${formatNumber(data.stock)}枚）`;
		}
		return;
	}
	closeModal('tx-modal');
	loadWarehouses();
});

// ---- 履歴照会 ----

const HISTORY_COLUMNS = 6;

function buildHistoryRow(t) {
	const tr = document.createElement('tr');
	const { date, time } = toJstParts(t.created_at);
	addCell(tr, date, 'first-col');
	addCell(tr, time);
	addCell(tr, t.user_name);
	addCell(tr, t.kind === 'in' ? '入庫' : '出庫', t.kind === 'in' ? 'kind-in' : 'kind-out');
	addCell(tr, formatNumber(t.quantity), 'num');
	addCell(tr, t.memo, 'memo');
	return tr;
}

async function openHistoryModal(w) {
	const title = document.getElementById('history-title');
	const tbody = document.getElementById('history-tbody');
	title.textContent = `${w.name} 入出庫履歴`;
	showMessage(tbody, HISTORY_COLUMNS, '読み込み中…');
	openModal('history-modal');
	document.querySelector('#history-modal .history-table-wrap').scrollTo(0, 0);

	const res = await apiFetch(`/api/flyer-warehouses/${w.warehouse_id}/transactions`);
	const data = await res.json();
	if (!res.ok) {
		showMessage(tbody, HISTORY_COLUMNS, data.error ?? '履歴の取得に失敗しました');
		return;
	}
	title.textContent = `${data.name} 入出庫履歴（在庫 ${formatNumber(data.stock)}枚）`;
	if (data.transactions.length === 0) {
		showMessage(tbody, HISTORY_COLUMNS, '履歴がありません');
		return;
	}
	tbody.innerHTML = '';
	for (const t of data.transactions) tbody.appendChild(buildHistoryRow(t));
}

document.getElementById('history-close').addEventListener('click', () => closeModal('history-modal'));

// 履歴のダイアログは外側（暗い部分）を押しても閉じる（更新のダイアログは入力中の内容を失わないよう、ボタンでだけ閉じる）
const historyOverlay = document.getElementById('history-modal');
historyOverlay.addEventListener('click', (e) => {
	if (e.target === historyOverlay) closeModal('history-modal');
});

loadWarehouses();
