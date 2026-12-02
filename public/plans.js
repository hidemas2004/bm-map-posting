// 計画参照（地域ごとに1つのMarkdown文書。閲覧・変更履歴は全員、編集は管理者のみ）。
// サーバー側は worker/plans.ts。差分と要約案は plan-diff.js。
// Markdownの描画は marked（GFM: 表に対応）、無害化は DOMPurify（plans.html で読み込む）。
//
// 文書中の画像・添付ファイルは `/plans/file/<キー>` で参照する。<img>・<a> は Authorization ヘッダを
// 付けられないため、描画後に
//   - 画像: 認証付きの GET /api/plan/files/<キー> で取り込み、blob URL に差し替える
//   - リンク: タップ時に5分間だけ有効な署名付きURLをもらって新しいタブで開く
import { diffLines, suggestSummary } from './plan-diff.js';

const SESSION_KEY = 'bm_posting_session';
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'xlsx', 'docx', 'pptx', 'csv', 'txt'];
const FILE_PATH_PREFIX = '/plans/file/';

const sessionRaw = sessionStorage.getItem(SESSION_KEY);
if (!sessionRaw) {
	location.href = '/login.html';
	throw new Error('not authenticated');
}
const session = JSON.parse(sessionRaw);
const isAdmin = session.user.role === '管理者';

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

const $ = (id) => document.getElementById(id);
const statusEl = $('plan-status');
function showStatus(message, isError = false) {
	statusEl.textContent = message;
	statusEl.classList.toggle('error', isError);
}

function formatDateTime(iso) {
	const d = new Date(iso);
	if (!iso || Number.isNaN(d.getTime())) return '';
	const pad = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ---- 状態 ----
const state = {
	mode: 'view', // 'view' | 'edit' | 'history'
	latest: null, // GET /api/plan の応答（最新版。版が無い間は rev_id:0 と初版の案）
	baseRevId: 0, // 編集を始めた時点の版番号（保存時の楽観的排他制御に使う）
	baseBody: '', // 編集を始めた時点の本文（要約案・差分の比較元）
	dirty: false,
};

// ---- Markdown の描画 ----
const imageCache = new Map(); // ファイルのパス → blob URL（同じ画像を何度も取りに行かない）

/** `/plans/file/<キー>` 形式のURLなら、そのパスを返す（クエリ等は除く） */
function planFilePath(url) {
	if (!url) return null;
	try {
		const u = new URL(url, location.origin);
		if (u.origin !== location.origin || !u.pathname.startsWith(FILE_PATH_PREFIX)) return null;
		return u.pathname;
	} catch {
		return null;
	}
}

function apiPathOf(filePath) {
	return `/api/plan/files/${filePath.slice(FILE_PATH_PREFIX.length)}`;
}

async function loadImage(img, filePath) {
	try {
		let blobUrl = imageCache.get(filePath);
		if (!blobUrl) {
			const res = await apiFetch(apiPathOf(filePath));
			if (!res.ok) throw new Error();
			blobUrl = URL.createObjectURL(await res.blob());
			imageCache.set(filePath, blobUrl);
		}
		img.src = blobUrl;
	} catch {
		img.alt = `（画像を表示できません: ${img.alt || filePath}）`;
	}
	img.classList.remove('loading');
}

async function openPlanFile(filePath) {
	// ボタンを押した直後にタブを開いておく（URLを待ってから開くと、スマホ等でポップアップとして止められるため）
	const tab = window.open('', '_blank');
	const res = await apiFetch(`${apiPathOf(filePath)}/link`, { method: 'POST' });
	const data = await res.json();
	if (!res.ok) {
		if (tab) tab.close();
		showStatus(data.error ?? 'ファイルを開けませんでした', true);
		return;
	}
	if (tab) tab.location.href = data.url;
	else location.href = data.url;
}

/** Markdownを描画して container の中身を置き換える */
function renderMarkdown(container, markdown) {
	const html = marked.parse(markdown ?? '', { gfm: true, breaks: true });
	// DOM断片として受け取り、画像のURLを差し替えてから文書に入れる（入れる前に読み込みが始まらないように）
	const fragment = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true });
	for (const img of fragment.querySelectorAll('img')) {
		const filePath = planFilePath(img.getAttribute('src'));
		if (!filePath) continue;
		img.removeAttribute('src');
		img.classList.add('loading');
		img.dataset.planFile = filePath;
	}
	for (const a of fragment.querySelectorAll('a[href]')) {
		const filePath = planFilePath(a.getAttribute('href'));
		if (filePath) {
			a.classList.add('plan-file');
			a.dataset.planFile = filePath;
		} else {
			a.target = '_blank';
			a.rel = 'noopener noreferrer';
		}
	}
	container.replaceChildren(fragment);
	for (const img of container.querySelectorAll('img[data-plan-file]')) loadImage(img, img.dataset.planFile);
}

// 添付ファイルのリンクは、タップ時に署名付きURLをもらって開く
document.addEventListener('click', (e) => {
	const a = e.target.closest('a[data-plan-file]');
	if (!a) return;
	e.preventDefault();
	openPlanFile(a.dataset.planFile);
});

// ---- 画面の切り替え ----
function setMode(mode) {
	state.mode = mode;
	for (const el of document.querySelectorAll('[data-mode]')) {
		let visible = el.dataset.mode === mode;
		if (el.id === 'edit-button') visible = visible && isAdmin;
		el.hidden = !visible;
	}
	$('edit-toolbar').hidden = mode !== 'edit';
	$('view-pane').hidden = mode !== 'view';
	$('edit-pane').hidden = mode !== 'edit';
	$('history-pane').hidden = mode !== 'history';
	window.scrollTo(0, 0);
}

function showLatest() {
	const doc = state.latest;
	$('old-version-banner').hidden = true;
	renderMarkdown($('plan-doc'), doc.body);
	$('plan-meta').textContent =
		doc.rev_id > 0
			? `第${doc.rev_id}版（${formatDateTime(doc.created_at)}・${doc.created_by_name}）`
			: 'まだ保存されていません（初版の案を表示しています）';
}

async function loadLatest() {
	const res = await apiFetch('/api/plan');
	const data = await res.json();
	if (!res.ok) {
		showStatus(data.error ?? '計画の取得に失敗しました', true);
		return false;
	}
	state.latest = data;
	return true;
}

// ---- 編集 ----
const editor = $('plan-editor');

function startEdit() {
	state.baseRevId = state.latest.rev_id;
	state.baseBody = state.latest.body;
	editor.value = state.latest.body;
	state.dirty = false;
	showTab('edit');
	setMode('edit');
	showStatus('');
}

function showTab(tab) {
	for (const b of document.querySelectorAll('[data-tab]')) b.classList.toggle('active', b.dataset.tab === tab);
	editor.hidden = tab !== 'edit';
	$('plan-preview').hidden = tab !== 'preview';
	for (const b of document.querySelectorAll('[data-insert]')) b.disabled = tab !== 'edit';
	if (tab === 'preview') renderMarkdown($('plan-preview'), editor.value);
}

function markDirty() {
	state.dirty = editor.value !== state.baseBody;
}
editor.addEventListener('input', markDirty);

window.addEventListener('beforeunload', (e) => {
	if (state.mode === 'edit' && state.dirty) e.preventDefault();
});
document.getElementById('back-link').addEventListener('click', (e) => {
	if (state.mode === 'edit' && state.dirty && !confirm('保存していない編集内容は失われます。よろしいですか？')) {
		e.preventDefault();
	} else {
		state.dirty = false;
	}
});

/** 選択範囲を text に置き換え、カーソルを置き換えた文字列の中の [selStart, selEnd) に置く */
function replaceSelection(text, selStart = text.length, selEnd = selStart) {
	const start = editor.selectionStart;
	editor.focus();
	editor.setRangeText(text, start, editor.selectionEnd, 'end');
	editor.setSelectionRange(start + selStart, start + selEnd);
	markDirty();
}

/** 選択範囲を含む行の範囲 */
function selectedLineRange() {
	const v = editor.value;
	const start = v.lastIndexOf('\n', editor.selectionStart - 1) + 1;
	let end = v.indexOf('\n', editor.selectionEnd);
	if (end < 0) end = v.length;
	return { start, end };
}

/** カーソル位置に、前後を空行で区切ったブロックを挿入する */
function insertBlock(block) {
	const v = editor.value;
	const pos = editor.selectionEnd;
	const before = v.slice(0, pos);
	const after = v.slice(pos);
	const lead = before === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
	const trail = after.startsWith('\n') ? '\n' : '\n\n';
	editor.setSelectionRange(pos, pos);
	replaceSelection(lead + block + trail, lead.length + block.length);
}

const TABLE_TEMPLATE = '| 項目 | 内容 |\n| --- | --- |\n|  |  |\n|  |  |';

function insertFormat(kind) {
	if (kind === 'heading') {
		const { start, end } = selectedLineRange();
		const line = editor.value.slice(start, end);
		const m = line.match(/^(#{1,6})\s+/);
		// 見出しでなければ「## 」を付け、見出しなら1段深くする（6段の次は見出しを外す）
		const next = m ? (m[1].length >= 6 ? line.slice(m[0].length) : `#${line}`) : `## ${line}`;
		editor.setSelectionRange(start, end);
		replaceSelection(next);
	} else if (kind === 'bold') {
		const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
		if (selected) replaceSelection(`**${selected}**`);
		else replaceSelection('**太字**', 2, 4);
	} else if (kind === 'list') {
		const { start, end } = selectedLineRange();
		const lines = editor.value.slice(start, end).split('\n');
		const allListed = lines.every((l) => /^\s*- /.test(l));
		const next = lines.map((l) => (allListed ? l.replace(/^(\s*)- /, '$1') : `- ${l}`)).join('\n');
		editor.setSelectionRange(start, end);
		replaceSelection(next);
	} else if (kind === 'table') {
		insertBlock(TABLE_TEMPLATE);
	} else if (kind === 'file') {
		$('file-input').click();
	}
}

async function uploadFiles(files) {
	const errors = [];
	const inserted = [];
	for (const file of files) {
		const ext = (file.name.match(/\.([A-Za-z0-9]+)$/)?.[1] ?? '').toLowerCase();
		if (!ALLOWED_EXTENSIONS.includes(ext)) {
			errors.push(`「${file.name}」: この形式はアップロードできません`);
			continue;
		}
		if (file.size > MAX_FILE_BYTES) {
			errors.push(`「${file.name}」: ファイルが大きすぎます（20MBまで）`);
			continue;
		}
		showStatus(`「${file.name}」をアップロードしています…`);
		const res = await apiFetch(`/api/plan/files?name=${encodeURIComponent(file.name)}`, {
			method: 'POST',
			headers: { 'Content-Type': file.type || 'application/octet-stream' },
			body: file,
		});
		const data = await res.json();
		if (!res.ok) {
			errors.push(`「${file.name}」: ${data.error ?? 'アップロードに失敗しました'}`);
			continue;
		}
		inserted.push(data.markdown);
	}
	if (inserted.length > 0) insertBlock(inserted.join('\n\n'));
	if (errors.length > 0) showStatus(errors.join(' / '), true);
	else showStatus(inserted.length > 0 ? `${inserted.length}件挿入しました` : '');
}

$('file-input').addEventListener('change', () => {
	const input = $('file-input');
	const files = [...input.files];
	input.value = '';
	if (files.length > 0) uploadFiles(files);
});

for (const b of document.querySelectorAll('[data-tab]')) b.addEventListener('click', () => showTab(b.dataset.tab));
for (const b of document.querySelectorAll('[data-insert]')) {
	// mousedown で既定動作を止め、ボタンを押してもテキスト欄の選択範囲が外れないようにする
	b.addEventListener('mousedown', (e) => e.preventDefault());
	b.addEventListener('click', () => insertFormat(b.dataset.insert));
}

$('cancel-button').addEventListener('click', () => {
	if (state.dirty && !confirm('保存していない編集内容を破棄します。よろしいですか？')) return;
	state.dirty = false;
	showLatest();
	setMode('view');
});

// ---- 保存 ----
const saveDialog = $('save-dialog');

function renderDiff(container, oldText, newText, { context = 2 } = {}) {
	const diff = diffLines(oldText, newText);
	container.replaceChildren();
	if (!diff.some((d) => d.type !== 'same')) {
		const div = document.createElement('div');
		div.className = 'gap';
		div.textContent = '（変更はありません）';
		container.appendChild(div);
		return;
	}
	// 変更行の前後 context 行だけを出し、それ以外は「…」にまとめる
	const show = diff.map(() => false);
	diff.forEach((d, i) => {
		if (d.type === 'same') return;
		for (let k = Math.max(0, i - context); k <= Math.min(diff.length - 1, i + context); k++) show[k] = true;
	});
	let skipped = 0;
	const flushGap = () => {
		if (skipped === 0) return;
		const div = document.createElement('div');
		div.className = 'gap';
		div.textContent = `… ${skipped}行 変更なし …`;
		container.appendChild(div);
		skipped = 0;
	};
	diff.forEach((d, i) => {
		if (!show[i]) {
			skipped++;
			return;
		}
		flushGap();
		const div = document.createElement('div');
		div.className = d.type;
		div.textContent = d.text;
		container.appendChild(div);
	});
	flushGap();
}

function openSaveDialog() {
	if (!state.dirty && state.baseRevId > 0) {
		showStatus('変更がありません');
		return;
	}
	$('summary-input').value = suggestSummary(state.baseBody, editor.value, { isFirst: state.baseRevId === 0 });
	renderDiff($('save-diff'), state.baseBody, editor.value);
	$('save-error').textContent = '';
	$('save-dialog-ok').disabled = false;
	saveDialog.showModal();
}

async function save() {
	const summary = $('summary-input').value.trim();
	if (!summary) {
		$('save-error').textContent = '要約を入力してください';
		return;
	}
	const okButton = $('save-dialog-ok');
	okButton.disabled = true;
	const res = await apiFetch('/api/plan', {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ base_rev_id: state.baseRevId, body: editor.value, summary }),
	});
	const data = await res.json();
	okButton.disabled = false;
	if (res.status === 409 && data.conflict) {
		await handleConflict(data);
		return;
	}
	if (!res.ok) {
		$('save-error').textContent = data.error ?? '保存に失敗しました';
		return;
	}
	saveDialog.close();
	state.latest = data;
	state.dirty = false;
	showLatest();
	setMode('view');
	showStatus(`第${data.rev_id}版を保存しました`);
}

/**
 * 他の管理者が先に保存していた場合。手元の編集内容は残したまま、比較元を最新版に切り替え、
 * 「最新版 → 手元の内容」の差分を見せる（そのまま保存すると、最新版を手元の内容で置き換えることになる）。
 */
async function handleConflict(data) {
	if (!(await loadLatest())) {
		$('save-error').textContent = data.error;
		return;
	}
	state.baseRevId = state.latest.rev_id;
	state.baseBody = state.latest.body;
	markDirty();
	$('summary-input').value = suggestSummary(state.baseBody, editor.value, { isFirst: state.baseRevId === 0 });
	renderDiff($('save-diff'), state.baseBody, editor.value);
	saveDialog.querySelector('details').open = true;
	$('save-error').textContent =
		`${data.error}。下の差分は「最新版 → あなたの編集内容」です。このまま保存すると最新版をあなたの内容で置き換えます。` +
		'内容を確かめてから保存するか、「戻る」で編集を続けてください。';
}

$('save-button').addEventListener('click', openSaveDialog);
$('save-dialog-ok').addEventListener('click', save);
$('save-dialog-cancel').addEventListener('click', () => saveDialog.close());

// ---- 変更履歴 ----
const revisionCache = new Map(); // 版番号 → 本文

async function fetchRevisionBody(revId) {
	if (revId <= 0) return '';
	if (revisionCache.has(revId)) return revisionCache.get(revId);
	const res = await apiFetch(`/api/plan/revisions/${revId}`);
	const data = await res.json();
	if (!res.ok) throw new Error(data.error ?? '版の取得に失敗しました');
	revisionCache.set(revId, data.body);
	return data.body;
}

async function showHistory() {
	setMode('history');
	showStatus('');
	const list = $('plan-history');
	list.replaceChildren();
	const res = await apiFetch('/api/plan/revisions');
	const revisions = await res.json();
	if (!res.ok) {
		showStatus(revisions.error ?? '変更履歴の取得に失敗しました', true);
		return;
	}
	$('history-empty').hidden = revisions.length > 0;
	revisions.forEach((rev, index) => {
		const prevRevId = revisions[index + 1]?.rev_id ?? 0;
		const li = document.createElement('li');
		const head = document.createElement('div');
		head.className = 'head';
		const ver = document.createElement('span');
		ver.className = 'ver';
		ver.textContent = `第${rev.rev_id}版`;
		const when = document.createElement('span');
		when.className = 'when';
		when.textContent = `${formatDateTime(rev.created_at)}・${rev.created_by_name}`;
		const summary = document.createElement('div');
		summary.className = 'summary';
		summary.textContent = rev.summary;
		head.append(ver, when, summary);
		const body = document.createElement('div');
		body.className = 'body';
		body.hidden = true;
		li.append(head, body);
		list.appendChild(li);

		head.addEventListener('click', async () => {
			if (!body.hidden) {
				body.hidden = true;
				return;
			}
			body.hidden = false;
			if (body.childElementCount > 0) return;
			body.textContent = '読み込み中…';
			try {
				const [oldBody, newBody] = await Promise.all([fetchRevisionBody(prevRevId), fetchRevisionBody(rev.rev_id)]);
				body.replaceChildren();
				const viewButton = document.createElement('button');
				viewButton.type = 'button';
				viewButton.textContent = 'この版の全文を見る';
				viewButton.addEventListener('click', () => showOldVersion(rev, newBody));
				const diff = document.createElement('div');
				diff.className = 'plan-diff';
				renderDiff(diff, oldBody, newBody);
				body.append(viewButton, diff);
			} catch (e) {
				body.textContent = e.message;
			}
		});
	});
}

function showOldVersion(rev, bodyText) {
	setMode('view');
	// 過去の版を見ている間は編集できないようにし、ヘッダには「本文に戻る」を出す
	$('edit-button').hidden = true;
	$('history-button').hidden = true;
	$('back-to-doc-button').hidden = false;
	const isLatest = rev.rev_id === state.latest.rev_id;
	$('old-version-label').textContent = `第${rev.rev_id}版${isLatest ? '（最新版）' : '（過去の版）'}を表示しています`;
	$('old-version-banner').hidden = false;
	renderMarkdown($('plan-doc'), bodyText);
	$('plan-meta').textContent = `第${rev.rev_id}版（${formatDateTime(rev.created_at)}・${rev.created_by_name}）: ${rev.summary}`;
}

function backToLatest() {
	showLatest();
	setMode('view');
	showStatus('');
}

$('history-button').addEventListener('click', showHistory);
$('back-to-doc-button').addEventListener('click', backToLatest);
$('old-version-back').addEventListener('click', backToLatest);
$('edit-button').addEventListener('click', startEdit);

// ---- 文字サイズ（標準 16px／大 20px。選んだサイズは端末に記憶する） ----
const FONT_SIZE_KEY = 'bm_posting_plan_font_size';

function applyFontSize(size) {
	document.body.classList.toggle('font-large', size === 'large');
	for (const b of document.querySelectorAll('[data-font-size]')) {
		const active = b.dataset.fontSize === size;
		b.classList.toggle('active', active);
		b.setAttribute('aria-pressed', String(active));
	}
}

for (const b of document.querySelectorAll('[data-font-size]')) {
	b.addEventListener('click', () => {
		applyFontSize(b.dataset.fontSize);
		try {
			localStorage.setItem(FONT_SIZE_KEY, b.dataset.fontSize);
		} catch {
			// 保存できない環境（プライベートブラウズ等）では、この画面を開いている間だけ有効にする
		}
	});
}

function savedFontSize() {
	try {
		return localStorage.getItem(FONT_SIZE_KEY) === 'large' ? 'large' : 'normal';
	} catch {
		return 'normal';
	}
}

// ---- 初期表示 ----
applyFontSize(savedFontSize());
setMode('view');
if (await loadLatest()) showLatest();
