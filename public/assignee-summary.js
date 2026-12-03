const SESSION_KEY = 'bm_posting_session';

const sessionRaw = sessionStorage.getItem(SESSION_KEY);
if (!sessionRaw) {
	location.href = '/login.html';
	throw new Error('not authenticated');
}
const session = JSON.parse(sessionRaw);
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

const COLUMN_COUNT = 8;

function formatNumber(n) {
	return n.toLocaleString('ja-JP');
}

/** 予定達成率（%）。予定が0なら null */
function rateOf(distributed, planned) {
	return planned > 0 ? (distributed / planned) * 100 : null;
}

/** 生産性（枚/人日）= 実績 ÷ 工数。工数が0なら null */
function productivityOf(distributed, personDays) {
	return personDays > 0 ? distributed / personDays : null;
}

function formatProductivity(distributed, personDays) {
	const p = productivityOf(distributed, personDays);
	return p === null ? '-' : formatNumber(Math.round(p));
}

function formatRate(distributed, planned) {
	const rate = rateOf(distributed, planned);
	return rate === null ? '-' : `${rate.toFixed(1)}%`;
}

/** 今日のJSTのカレンダー日（YYYY-MM-DD）。toISOString() のままだとUTCなので朝9時前は前日になる */
function todayJst() {
	return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** サーバーが保存するUTCのISO日時を、JSTのカレンダー日（YY-MM-DD）にする */
function formatJstDate(iso) {
	if (!iso) return '-';
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return '-';
	return new Date(d.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(2, 10);
}

function addCell(row, text, className) {
	const cell = document.createElement('td');
	cell.textContent = text;
	if (className) cell.className = className;
	row.appendChild(cell);
}

function buildRow(row) {
	const tr = document.createElement('tr');
	addCell(tr, row.user_name, 'first-col');
	addCell(tr, formatNumber(row.area_count), 'num');
	addCell(tr, formatNumber(row.planned_total), 'num');
	addCell(tr, formatNumber(row.distributed_total), 'num');
	addCell(tr, formatProductivity(row.distributed_total, row.person_days), 'num');
	addCell(tr, formatRate(row.distributed_total, row.planned_total), 'num');
	addCell(tr, formatJstDate(row.first_activity_at), 'date');
	addCell(tr, formatJstDate(row.last_activity_at), 'date');
	return tr;
}

/** 合計行の生産性 = 実績の合計 ÷ 期間全体の稼働工数（稼働状況の「生産性」と同じ値） */
function buildTotalRow(total, stats) {
	const tr = document.createElement('tr');
	tr.className = 'total-row';
	addCell(tr, '全体合計', 'first-col');
	addCell(tr, formatNumber(total.area_count), 'num');
	addCell(tr, formatNumber(total.planned_total), 'num');
	addCell(tr, formatNumber(total.distributed_total), 'num');
	addCell(tr, formatProductivity(total.distributed_total, stats.person_days), 'num');
	addCell(tr, formatRate(total.distributed_total, total.planned_total), 'num');
	addCell(tr, formatJstDate(total.first_activity_at), 'date');
	addCell(tr, formatJstDate(total.last_activity_at), 'date');
	return tr;
}

// ---- 期間全体の稼働状況 ----

function fillStats(el, items) {
	el.innerHTML = '';
	for (const [label, value] of items) {
		const span = document.createElement('span');
		span.append(`${label}: `);
		const b = document.createElement('b');
		b.textContent = value;
		span.appendChild(b);
		el.appendChild(span);
	}
}

/** ターム・期間の行の下に、稼働日数・稼働人数・稼働工数・平均稼働・生産性を並べる */
function renderTermStats(stats, total) {
	const el = document.getElementById('term-stats');
	if (!stats) {
		el.innerHTML = '';
		return;
	}
	// 平均稼働（人/日）= 稼働工数 ÷ 稼働日数（1日あたり何人が稼働したか。小数1桁）
	const averageWorkers = stats.work_days > 0 ? `${(stats.person_days / stats.work_days).toFixed(1)}人/日` : '-';
	fillStats(el, [
		['稼働日数', `${formatNumber(stats.work_days)}日`],
		['稼働人数', `${formatNumber(stats.workers)}人`],
		['稼働工数', `${formatNumber(stats.person_days)}人日`],
		['平均稼働', averageWorkers],
		['生産性', stats.person_days > 0 ? `${formatProductivity(total.distributed_total, stats.person_days)}枚/人日` : '-'],
	]);
}

// ---- 並べ替え（見出しを押すと昇順→降順と切り替える。合計行は常に先頭） ----

const sortState = { key: 'user_name', dir: 'asc' };

function sortValue(row, key) {
	if (key === 'rate') return rateOf(row.distributed_total, row.planned_total);
	if (key === 'productivity') return productivityOf(row.distributed_total, row.person_days);
	return row[key];
}

function compareRows(a, b) {
	const va = sortValue(a, sortState.key);
	const vb = sortValue(b, sortState.key);
	// 値がない（達成率の予定0・稼働日なし）行は、昇順・降順どちらでも末尾に置く
	if (va === null && vb === null) return a.user_name.localeCompare(b.user_name, 'ja');
	if (va === null) return 1;
	if (vb === null) return -1;
	let diff;
	if (typeof va === 'string') diff = sortState.key === 'user_name' ? va.localeCompare(vb, 'ja') : va < vb ? -1 : va > vb ? 1 : 0;
	else diff = va - vb;
	if (diff === 0) return a.user_name.localeCompare(b.user_name, 'ja'); // 同じ値は氏名順
	return sortState.dir === 'asc' ? diff : -diff;
}

function updateSortIndicators() {
	for (const th of document.querySelectorAll('th.sortable')) {
		if (th.dataset.sort === sortState.key) th.dataset.dir = sortState.dir;
		else delete th.dataset.dir;
	}
}

let currentData = null;

function renderTable() {
	const tbody = document.getElementById('summary-tbody');
	tbody.innerHTML = '';
	tbody.appendChild(buildTotalRow(currentData.total, currentData.term_stats)); // 合計行は明細の先頭に置く
	for (const row of [...currentData.rows].sort(compareRows)) {
		tbody.appendChild(buildRow(row));
	}
}

for (const th of document.querySelectorAll('th.sortable')) {
	th.addEventListener('click', () => {
		const key = th.dataset.sort;
		if (sortState.key === key) {
			sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
		} else {
			sortState.key = key;
			// 文字列（氏名）と日付は昇順、数値は大きい順から見たいことが多いので降順で始める
			sortState.dir = ['user_name', 'first_activity_at', 'last_activity_at'].includes(key) ? 'asc' : 'desc';
		}
		updateSortIndicators();
		if (currentData) renderTable();
	});
}
updateSortIndicators();

function showMessage(tbody, message) {
	tbody.innerHTML = '';
	const tr = document.createElement('tr');
	const td = document.createElement('td');
	td.colSpan = COLUMN_COUNT;
	td.className = 'empty-row';
	td.textContent = message;
	tr.appendChild(td);
	tbody.appendChild(tr);
}

let loadSeq = 0;

function showError(message) {
	currentData = null;
	renderTermStats(null);
	showMessage(document.getElementById('summary-tbody'), message);
}

async function loadSummary() {
	const termId = document.getElementById('term-select').value;
	const from = document.getElementById('period-from').value;
	const to = document.getElementById('period-to').value;
	const tbody = document.getElementById('summary-tbody');
	if (!termId) {
		showMessage(tbody, 'タームがありません');
		return;
	}
	const seq = ++loadSeq; // 入力エラーの表示より前に返ってきた古い結果を捨てるため、先に番号を進める
	if (!from || !to) {
		showError('期間の開始日と終了日を入力してください');
		return;
	}
	if (from > to) {
		showError('期間の開始日が終了日より後になっています');
		return;
	}

	const params = new URLSearchParams({ term_id: termId, from, to });
	const res = await apiFetch(`/api/assignee-summary?${params}`);
	const data = await res.json();
	if (seq !== loadSeq) return; // タームや期間を続けて切り替えたときは最後の結果だけを表示する

	if (!res.ok) {
		showError(data.error ?? '取得に失敗しました');
		return;
	}
	renderTermStats(data.term_stats, data.total);
	if (data.rows.length === 0) {
		currentData = null;
		showMessage(tbody, '対象のユーザーがいません');
		return;
	}

	currentData = data;
	renderTable();
}

/** タームの開始日・終了日（term_id → { start, end }。YYYY-MM-DD、進行中のタームは end が null）。期間の初期値に使う */
const termPeriods = new Map();

/** 期間を選択中のタームの全期間（開始日〜終了日。進行中のタームは開始日〜今日）にする */
function resetPeriod() {
	const termId = document.getElementById('term-select').value;
	const period = termPeriods.get(termId);
	document.getElementById('period-from').value = period?.start ?? '';
	document.getElementById('period-to').value = period?.end ?? todayJst();
}

async function loadTerms() {
	const select = document.getElementById('term-select');
	const res = await apiFetch('/api/terms');
	const terms = await res.json();
	if (!res.ok) {
		showMessage(document.getElementById('summary-tbody'), terms.error ?? 'タームの取得に失敗しました');
		return false;
	}
	for (const term of terms) {
		const option = document.createElement('option');
		option.value = String(term.term_id);
		termPeriods.set(option.value, { start: term.start_date, end: term.status === '進行中' ? null : term.end_date });
		option.textContent = `${term.term_name}${term.status === '進行中' ? '' : '（完了）'}`;
		select.appendChild(option);
	}
	// 初期値は進行中のターム。無ければ一番新しいターム（/api/terms は新しい順）
	const inProgress = terms.find((t) => t.status === '進行中');
	if (inProgress) select.value = String(inProgress.term_id);
	resetPeriod();
	return true;
}

document.getElementById('term-select').addEventListener('change', () => {
	resetPeriod();
	loadSummary();
});
for (const id of ['period-from', 'period-to']) {
	const input = document.getElementById(id);
	input.addEventListener('change', loadSummary);
	// 狭い画面ではカレンダーアイコンを隠している（style.css）ので、欄を押したら日付の選択画面を開く
	input.addEventListener('click', () => {
		try {
			input.showPicker?.();
		} catch {
			// 対応していないブラウザ・開けない状況では何もしない（キーボードで入力できる）
		}
	});
}

async function init() {
	if (await loadTerms()) loadSummary();
}
init();
