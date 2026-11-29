// 計画参照（計画資料のPDFの一覧・参照・ダウンロード。アップロードと削除は管理者のみ）。
// サーバー側は worker/plans.ts。参照・ダウンロードは、ボタンを押したときに5分間だけ有効なURLをもらって開く
// （新しいタブで直接開く場合は Authorization ヘッダを付けられないため）。
const SESSION_KEY = 'bm_posting_session';
const MAX_FILE_BYTES = 50 * 1024 * 1024;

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

const statusEl = document.getElementById('plans-status');
function showStatus(message, isError = false) {
	statusEl.textContent = message;
	statusEl.classList.toggle('error', isError);
}

function formatSize(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDateTime(iso) {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return '';
	const pad = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function addCell(row, text, className) {
	const cell = document.createElement('td');
	cell.textContent = text;
	if (className) cell.className = className;
	row.appendChild(cell);
	return cell;
}

function addButton(parent, label, className, onClick) {
	const button = document.createElement('button');
	button.type = 'button';
	button.textContent = label;
	if (className) button.className = className;
	button.addEventListener('click', () => onClick(button));
	parent.appendChild(button);
}

async function requestLink(name, download) {
	const res = await apiFetch(`/api/plans/${encodeURIComponent(name)}/link${download ? '?download=1' : ''}`, {
		method: 'POST',
	});
	const data = await res.json();
	if (!res.ok) throw new Error(data.error ?? 'リンクの取得に失敗しました');
	return data.url;
}

// 参照：ボタンを押した直後にタブを開いておく（URLを待ってから開くと、スマホ等でポップアップとして止められるため）
async function openPlan(name) {
	const tab = window.open('', '_blank');
	try {
		const url = await requestLink(name, false);
		if (tab) tab.location.href = url;
		else location.href = url;
	} catch (e) {
		if (tab) tab.close();
		showStatus(e.message, true);
	}
}

async function downloadPlan(name) {
	try {
		const url = await requestLink(name, true);
		const a = document.createElement('a');
		a.href = url;
		a.download = name;
		document.body.appendChild(a);
		a.click();
		a.remove();
	} catch (e) {
		showStatus(e.message, true);
	}
}

async function deletePlan(name, button) {
	if (!confirm(`「${name}」を削除します。よろしいですか？`)) return;
	button.disabled = true;
	const res = await apiFetch(`/api/plans/${encodeURIComponent(name)}`, { method: 'DELETE' });
	const data = await res.json();
	if (!res.ok) {
		showStatus(data.error ?? '削除に失敗しました', true);
		button.disabled = false;
		return;
	}
	showStatus(`「${name}」を削除しました`);
	await loadPlans();
}

async function loadPlans() {
	const res = await apiFetch('/api/plans');
	const files = await res.json();
	if (!res.ok) {
		showStatus(files.error ?? '一覧の取得に失敗しました', true);
		return;
	}
	const tbody = document.getElementById('plans-tbody');
	tbody.replaceChildren();
	for (const f of files) {
		const row = document.createElement('tr');
		addCell(row, f.name);
		addCell(row, formatSize(f.size), 'num');
		addCell(row, formatDateTime(f.uploaded_at));
		const actions = addCell(row, '', 'actions');
		addButton(actions, '参照', 'primary', () => openPlan(f.name));
		addButton(actions, 'ダウンロード', '', () => downloadPlan(f.name));
		if (isAdmin) addButton(actions, '削除', 'danger', (button) => deletePlan(f.name, button));
		tbody.appendChild(row);
	}
	document.getElementById('plans-empty').style.display = files.length === 0 ? 'block' : 'none';
}

async function uploadOne(file) {
	const path = `/api/plans/${encodeURIComponent(file.name)}`;
	const put = (overwrite) =>
		apiFetch(`${path}${overwrite ? '?overwrite=1' : ''}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/pdf' },
			body: file,
		});
	let res = await put(false);
	let data = await res.json();
	if (res.status === 409 && data.exists) {
		if (!confirm(`「${file.name}」は既にあります。上書きしますか？`)) return 'skipped';
		res = await put(true);
		data = await res.json();
	}
	if (!res.ok) throw new Error(`「${file.name}」: ${data.error ?? 'アップロードに失敗しました'}`);
	return 'uploaded';
}

async function uploadFiles(files) {
	const button = document.getElementById('upload-button');
	button.disabled = true;
	let uploaded = 0;
	const errors = [];
	for (const file of files) {
		if (!/\.pdf$/i.test(file.name)) {
			errors.push(`「${file.name}」: PDFファイル（.pdf）だけアップロードできます`);
			continue;
		}
		if (file.size > MAX_FILE_BYTES) {
			errors.push(`「${file.name}」: ファイルが大きすぎます（50MBまで）`);
			continue;
		}
		showStatus(`「${file.name}」をアップロードしています…`);
		try {
			if ((await uploadOne(file)) === 'uploaded') uploaded++;
		} catch (e) {
			errors.push(e.message);
		}
	}
	button.disabled = false;
	await loadPlans();
	if (errors.length > 0) showStatus(errors.join(' / '), true);
	else showStatus(uploaded > 0 ? `${uploaded}件アップロードしました` : '');
}

if (isAdmin) {
	const button = document.getElementById('upload-button');
	const input = document.getElementById('upload-input');
	button.style.display = '';
	button.addEventListener('click', () => input.click());
	input.addEventListener('change', () => {
		const files = [...input.files];
		input.value = '';
		if (files.length > 0) uploadFiles(files);
	});
}

loadPlans();
