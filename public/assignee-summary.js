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

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 棒グラフのアイコン（グラフボタン用） */
function chartIcon() {
	const svg = document.createElementNS(SVG_NS, 'svg');
	svg.setAttribute('viewBox', '0 0 16 16');
	svg.setAttribute('aria-hidden', 'true');
	for (const [x, y, h] of [[2, 9, 5], [6.5, 4, 10], [11, 7, 7]]) {
		const rect = document.createElementNS(SVG_NS, 'rect');
		rect.setAttribute('x', String(x));
		rect.setAttribute('y', String(y));
		rect.setAttribute('width', '3');
		rect.setAttribute('height', String(h));
		rect.setAttribute('fill', 'currentColor');
		svg.appendChild(rect);
	}
	return svg;
}

/** 担当者名のセル（名前の右に「グラフ」ボタン）。userId が null なら全体合計 */
function addNameCell(tr, name, userId, plannedTotal) {
	const cell = document.createElement('td');
	cell.className = 'first-col';
	// 名前は左、ボタンは列の右端にそろえる
	const inner = document.createElement('div');
	inner.className = 'name-cell';
	const label = document.createElement('span');
	label.textContent = name;
	inner.appendChild(label);
	const button = document.createElement('button');
	button.type = 'button';
	button.className = 'chart-button';
	button.title = '実績グラフ';
	button.setAttribute('aria-label', `${name}の実績グラフ`);
	button.appendChild(chartIcon());
	button.addEventListener('click', () => openChart(name, userId, plannedTotal));
	inner.appendChild(button);
	cell.appendChild(inner);
	tr.appendChild(cell);
}

function buildRow(row) {
	const tr = document.createElement('tr');
	addNameCell(tr, row.user_name, row.user_id, row.planned_total);
	addCell(tr, formatNumber(row.planned_total), 'num');
	addCell(tr, formatNumber(row.distributed_total), 'num');
	addCell(tr, formatNumber(row.person_days), 'num');
	addCell(tr, formatProductivity(row.distributed_total, row.person_days), 'num');
	addCell(tr, formatRate(row.distributed_total, row.planned_total), 'num');
	addCell(tr, formatJstDate(row.first_activity_at), 'date');
	addCell(tr, formatJstDate(row.last_activity_at), 'date');
	return tr;
}

/**
 * 合計行の稼働工数 = 全員の稼働工数の合計、生産性 = 実績の合計 ÷ その値。
 * 各行と同じく 稼働工数 × 生産性 = 実績 になる
 */
function buildTotalRow(total) {
	const tr = document.createElement('tr');
	tr.className = 'total-row';
	addNameCell(tr, '全体合計', null, total.planned_total);
	addCell(tr, formatNumber(total.planned_total), 'num');
	addCell(tr, formatNumber(total.distributed_total), 'num');
	addCell(tr, formatNumber(total.person_days), 'num');
	addCell(tr, formatProductivity(total.distributed_total, total.person_days), 'num');
	addCell(tr, formatRate(total.distributed_total, total.planned_total), 'num');
	addCell(tr, formatJstDate(total.first_activity_at), 'date');
	addCell(tr, formatJstDate(total.last_activity_at), 'date');
	return tr;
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

/** 担当者列の見出しの (n名/稼働m名)。n = ログインできるユーザーの数、m = 期間内に稼働した人の数 */
function renderMemberCount(rows) {
	const el = document.getElementById('member-count');
	el.textContent = rows ? `(${rows.length}名/稼働${rows.filter((r) => r.person_days > 0).length}名)` : '';
}

function renderTable() {
	renderMemberCount(currentData.rows);
	const tbody = document.getElementById('summary-tbody');
	tbody.innerHTML = '';
	tbody.appendChild(buildTotalRow(currentData.total)); // 合計行は明細の先頭に置く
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
	renderMemberCount(null);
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
	if (data.rows.length === 0) {
		currentData = null;
		renderMemberCount(null);
		showMessage(tbody, '対象のユーザーがいません');
		return;
	}

	currentData = data;
	renderTable();
}

// ---- 実績グラフ（名前の右のボタン。期間の指定に関係なくターム全体） ----

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

/**
 * その年の祝日（YYYY-MM-DD の Set）。祝日法の規則から計算する（現行の規則。2020年以降向け）:
 * 固定日・ハッピーマンデー・春分/秋分（1980〜2099年の近似式）・振替休日・国民の休日
 */
const holidayCache = new Map();
function holidaysOf(year) {
	if (holidayCache.has(year)) return holidayCache.get(year);
	const pad = (n) => String(n).padStart(2, '0');
	const ymd = (m, d) => `${year}-${pad(m)}-${pad(d)}`;
	/** m月の第n月曜日 */
	const nthMonday = (m, n) => {
		const firstWd = new Date(Date.UTC(year, m - 1, 1)).getUTCDay();
		return ymd(m, 1 + ((8 - firstWd) % 7) + (n - 1) * 7);
	};
	const y = year - 1980;
	const spring = Math.floor(20.8431 + 0.242194 * y - Math.floor(y / 4));
	const autumn = Math.floor(23.2488 + 0.242194 * y - Math.floor(y / 4));
	const base = [
		ymd(1, 1), nthMonday(1, 2), ymd(2, 11), ymd(2, 23), ymd(3, spring), ymd(4, 29),
		ymd(5, 3), ymd(5, 4), ymd(5, 5), nthMonday(7, 3), ymd(8, 11), nthMonday(9, 3),
		ymd(9, autumn), nthMonday(10, 2), ymd(11, 3), ymd(11, 23),
	];
	const set = new Set(base);
	const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
	// 国民の休日: 前後の日が祝日の平日（9月の敬老の日と秋分の日の間など）
	for (const date of base) {
		const next = nextDate(date);
		const afterNext = nextDate(next);
		if (set.has(afterNext) && !set.has(next) && weekday(next) !== 0) set.add(next);
	}
	// 振替休日: 日曜の祝日の後の、最初の祝日でない日
	for (const date of base) {
		if (weekday(date) !== 0) continue;
		let d = nextDate(date);
		while (set.has(d)) d = nextDate(d);
		set.add(d);
	}
	holidayCache.set(year, set);
	return set;
}

/** 日付の種類。'holiday'（日曜・祝日）/ 'saturday' / 'weekday' */
function dayKind(date) {
	const wd = new Date(`${date}T00:00:00Z`).getUTCDay();
	if (wd === 0 || holidaysOf(Number(date.slice(0, 4))).has(date)) return 'holiday';
	return wd === 6 ? 'saturday' : 'weekday';
}

/** 日付の文字の色 */
const LABEL_COLORS = { weekday: '#374151', saturday: '#2563eb', holiday: '#dc2626' };

/** YYYY-MM-DD の翌日 */
function nextDate(date) {
	const d = new Date(`${date}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + 1);
	return d.toISOString().slice(0, 10);
}

/** start〜end（どちらもYYYY-MM-DD、両端を含む）の日付の配列 */
function dateRange(start, end) {
	const dates = [];
	for (let d = start; d <= end && dates.length < 1000; d = nextDate(d)) dates.push(d);
	return dates;
}

function svgEl(name, attrs, text) {
	const el = document.createElementNS(SVG_NS, name);
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
	if (text !== undefined) el.textContent = text;
	return el;
}

/** 軸の上端（100単位に切り上げる。521なら600） */
function axisMax(value) {
	return Math.max(100, Math.ceil(value / 100) * 100);
}

/** 軸の目盛り（0〜max。max は100の倍数。割り切れる3〜6等分にし、なければ4等分） */
function axisTicks(max) {
	const hundreds = max / 100;
	const n = [5, 4, 6, 3].find((k) => hundreds % k === 0) ?? 4;
	const ticks = [];
	for (let i = 0; i <= n; i++) ticks.push(Math.round((max * i) / n));
	return [...new Set(ticks)];
}

/**
 * 日別の棒（左軸: 1日の枚数。上端はその人の一日最大値）と累積の折れ線（右軸: 上端は予定枚数。
 * 累積が予定を超えたら累積の最大値）の複合グラフを描く。上端はどちらも100単位に切り上げ、予定枚数は
 * 点線で示す。差し引きマイナスの日があるときだけ
 * 左軸の下限を負にし、右軸もゼロの高さをそろえる。
 * 左軸・右軸は別のSVGにして常に表示し、間のグラフ本体だけを横にスクロールする
 */
function drawChart(wrap, dates, totals, plannedTotal) {
	const values = dates.map((d) => totals.get(d) ?? 0);
	const cumulative = [];
	let sum = 0;
	for (const v of values) cumulative.push((sum += v));
	const leftMax = axisMax(Math.max(...values));
	const leftMin = Math.min(0, Math.floor(Math.min(...values) / 100) * 100);
	const rightMax = axisMax(Math.max(plannedTotal, ...cumulative));
	const negRatio = -leftMin / leftMax; // ゼロより下の部分の高さ（上側に対する比）
	const rightMin = Math.min(-rightMax * negRatio, ...cumulative);

	const axisLW = 46; // 左軸の幅
	const axisRW = 52; // 右軸の幅
	const padT = 34; // 棒の上の枚数（縦書き）が入る高さ
	const padB = 54; // 日付（縦書き）が入る高さ
	// スマホを横にしたときなど画面の高さが低いときは、ダイアログが画面に収まるようグラフを低くする
	const panel = wrap.closest('.modal-panel');
	const panelStyle = getComputedStyle(panel);
	const otherH =
		panel.clientHeight - wrap.offsetHeight - parseFloat(panelStyle.paddingTop) - parseFloat(panelStyle.paddingBottom);
	const availH = Math.floor(parseFloat(panelStyle.maxHeight) - otherH - parseFloat(panelStyle.paddingTop) - parseFloat(panelStyle.paddingBottom));
	const scrollbarH = 16; // グラフ本体の横スクロールバーの分
	const plotH = Math.max(80, Math.min(240, availH - padT - padB - scrollbarH));
	const height = padT + plotH + padB;
	const dayW = 16;

	wrap.innerHTML = '';
	const scroller = document.createElement('div');
	scroller.className = 'chart-scroll';
	const leftAxis = svgEl('svg', { width: axisLW, height, 'font-size': 10, class: 'chart-axis' });
	const rightAxis = svgEl('svg', { width: axisRW, height, 'font-size': 10, class: 'chart-axis' });
	wrap.append(leftAxis, scroller, rightAxis);
	// 日数が少ないときは表示幅いっぱいに広げる
	const plotW = Math.max(dates.length * dayW, scroller.clientWidth);
	const stepX = plotW / dates.length;
	const svg = svgEl('svg', { width: plotW, height, 'font-size': 10 });
	scroller.appendChild(svg);

	// ゼロの高さは左右の軸で共通
	const zeroY = padT + plotH * (leftMax / (leftMax - leftMin));
	const yLeft = (v) => (v >= 0 ? zeroY - (v / leftMax) * (zeroY - padT) : zeroY + (v / leftMin) * (padT + plotH - zeroY));
	const yRight = (v) =>
		v >= 0 ? zeroY - (v / rightMax) * (zeroY - padT) : zeroY + (rightMin < 0 ? (v / rightMin) * (padT + plotH - zeroY) : 0);
	const xCenter = (i) => stepX * (i + 0.5);

	// 横の目盛り線と左軸（1日の枚数）
	const leftTicks = axisTicks(leftMax);
	if (leftMin < 0) leftTicks.unshift(leftMin);
	for (const t of leftTicks) {
		const y = yLeft(t);
		svg.appendChild(svgEl('line', { x1: 0, x2: plotW, y1: y, y2: y, stroke: t === 0 ? '#9ca3af' : '#e5e7eb' }));
		leftAxis.appendChild(svgEl('text', { x: axisLW - 5, y: y + 3, 'text-anchor': 'end', fill: '#2563eb' }, formatNumber(t)));
	}
	// 右軸（累積枚数）
	for (const t of axisTicks(rightMax)) {
		rightAxis.appendChild(svgEl('text', { x: 5, y: yRight(t) + 3, fill: '#dc2626' }, formatNumber(t)));
	}
	leftAxis.appendChild(svgEl('text', { x: axisLW - 5, y: padT - 20, 'text-anchor': 'end', fill: '#2563eb' }, '枚/日'));
	rightAxis.appendChild(svgEl('text', { x: 5, y: padT - 20, fill: '#dc2626' }, '累積'));
	leftAxis.appendChild(svgEl('line', { x1: axisLW - 0.5, x2: axisLW - 0.5, y1: padT, y2: padT + plotH, stroke: '#9ca3af' }));
	rightAxis.appendChild(svgEl('line', { x1: 0.5, x2: 0.5, y1: padT, y2: padT + plotH, stroke: '#9ca3af' }));

	// 棒と日付・曜日（どちらも左に90度回転した縦書き）
	const barW = Math.max(4, Math.min(22, stepX * 0.65));
	const vertical = (x, y, attrs, text) =>
		svgEl('text', { x, y, transform: `rotate(-90 ${x} ${y})`, 'dominant-baseline': 'central', ...attrs }, text);
	dates.forEach((date, i) => {
		const v = values[i];
		const x = xCenter(i);
		const [, m, d] = date.split('-');
		if (v !== 0) {
			const y = yLeft(v);
			const bar = svgEl('rect', {
				x: x - barW / 2,
				y: Math.min(y, zeroY),
				width: barW,
				height: Math.max(1, Math.abs(zeroY - y)),
				fill: v > 0 ? '#93c5fd' : '#fca5a5',
			});
			bar.appendChild(svgEl('title', {}, `${Number(m)}/${Number(d)}: ${formatNumber(v)}枚（累積 ${formatNumber(cumulative[i])}枚）`));
			svg.appendChild(bar);
			svg.appendChild(
				v > 0
					? vertical(x, y - 3, { 'text-anchor': 'start', fill: '#374151', 'font-size': 9 }, formatNumber(v))
					: vertical(x, y + 3, { 'text-anchor': 'end', fill: '#374151', 'font-size': 9 }, formatNumber(v)),
			);
		}
		const wd = new Date(`${date}T00:00:00Z`).getUTCDay();
		const color = LABEL_COLORS[dayKind(date)];
		svg.appendChild(vertical(x, padT + plotH + 4, { 'text-anchor': 'end', fill: color }, `${Number(m)}/${Number(d)}(${WEEKDAYS[wd]})`));
	});

	// 予定枚数の位置（右軸の上端は100単位に切り上げているので、予定は点線で示す）
	if (plannedTotal > 0) {
		const y = yRight(plannedTotal);
		svg.appendChild(svgEl('line', { x1: 0, x2: plotW, y1: y, y2: y, stroke: '#dc2626', 'stroke-dasharray': '4 3' }));
		rightAxis.appendChild(svgEl('text', { x: 5, y: y - 6, fill: '#dc2626', 'font-size': 9 }, '予定'));
	}

	// 累積の折れ線
	const points = cumulative.map((c, i) => `${xCenter(i)},${yRight(c)}`).join(' ');
	svg.appendChild(svgEl('polyline', { points, fill: 'none', stroke: '#dc2626', 'stroke-width': 2 }));
	cumulative.forEach((c, i) => {
		const dot = svgEl('circle', { cx: xCenter(i), cy: yRight(c), r: 2, fill: '#dc2626' });
		dot.appendChild(svgEl('title', {}, `${dates[i].slice(5).replace('-', '/')}: 累積 ${formatNumber(c)}枚`));
		svg.appendChild(dot);
	});

	// 最新の日が見えるよう右端までスクロールしておく
	scroller.scrollLeft = scroller.scrollWidth;
}

function showChartMessage(wrap, message) {
	wrap.innerHTML = '';
	const div = document.createElement('div');
	div.className = 'chart-message';
	div.textContent = message;
	wrap.appendChild(div);
}

const chartModal = document.getElementById('chart-modal');
let chartSeq = 0;

function closeChart() {
	chartSeq++; // 取得中の結果は捨てる
	chartModal.classList.remove('show');
}

/** userId が null なら全体合計（ログインできるユーザー全員の担当区画）のグラフ */
async function openChart(name, userId, plannedTotal) {
	const select = document.getElementById('term-select');
	const termId = select.value;
	const period = termPeriods.get(termId);
	const termName = select.selectedOptions[0]?.textContent ?? '';
	document.getElementById('chart-title').textContent = `${name}の実績（${termName}）`;
	const wrap = document.getElementById('chart-wrap');
	showChartMessage(wrap, '読み込み中…');
	chartModal.classList.add('show');
	if (!period?.start) {
		showChartMessage(wrap, 'タームの開始日がわかりません');
		return;
	}

	lastChart = null;
	const seq = ++chartSeq;
	const params = new URLSearchParams({ term_id: termId });
	if (userId) params.set('user_id', userId);
	const res = await apiFetch(`/api/assignee-summary/daily?${params}`);
	const data = await res.json();
	if (seq !== chartSeq) return;
	if (!res.ok) {
		showChartMessage(wrap, data.error ?? '取得に失敗しました');
		return;
	}
	// 横軸はターム開始日〜照会当日（完了したタームは終了日）
	const dates = dateRange(period.start, period.end ?? todayJst());
	if (dates.length === 0) {
		showChartMessage(wrap, '表示する日付がありません');
		return;
	}
	const totals = new Map(data.days.map((d) => [d.date, d.total]));
	if (plannedTotal === 0 && data.days.length === 0) {
		showChartMessage(wrap, '予定も記録もありません');
		return;
	}
	lastChart = { dates, totals, plannedTotal };
	drawChart(wrap, dates, totals, plannedTotal);
}

// 画面の向きや大きさが変わったら描き直す（高さ・幅を合わせ直す）
let lastChart = null;
let resizeTimer = null;
window.addEventListener('resize', () => {
	clearTimeout(resizeTimer);
	resizeTimer = setTimeout(() => {
		if (!lastChart || !chartModal.classList.contains('show')) return;
		const wrap = document.getElementById('chart-wrap');
		if (!wrap.querySelector('svg')) return;
		drawChart(wrap, lastChart.dates, lastChart.totals, lastChart.plannedTotal);
	}, 150);
});

document.getElementById('chart-close').addEventListener('click', closeChart);
chartModal.addEventListener('click', (e) => {
	if (e.target === chartModal) closeChart(); // 枠の外を押したら閉じる
});
document.addEventListener('keydown', (e) => {
	if (e.key === 'Escape' && chartModal.classList.contains('show')) closeChart();
});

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
