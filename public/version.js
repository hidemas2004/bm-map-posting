// バージョン情報ページ。履歴は public/versions.json（先頭が最新。mainへのマージごとに1件追記する。CLAUDE.md参照）。
// 反映日時（DEPLOYED_AT）は /config.js が出す、この地域へデプロイした日時（worker/config.ts）。
const SESSION_KEY = 'bm_posting_session';

if (!sessionStorage.getItem(SESSION_KEY)) {
	location.href = '/login.html';
	throw new Error('not authenticated');
}

function formatDateTime(iso) {
	const d = iso ? new Date(iso) : null;
	if (!d || Number.isNaN(d.getTime())) return '不明';
	const pad = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function appendText(parent, tag, className, text) {
	const el = document.createElement(tag);
	el.className = className;
	el.textContent = text;
	parent.appendChild(el);
	return el;
}

async function loadVersions() {
	const current = document.getElementById('current-version');
	const meta = document.getElementById('version-meta');
	let versions;
	try {
		const res = await fetch('/versions.json', { cache: 'no-cache' });
		versions = await res.json();
	} catch {
		meta.textContent = 'バージョン情報の取得に失敗しました';
		return;
	}

	current.textContent = `バージョン ${versions[0]?.version ?? '不明'}`;
	const region = typeof REGION_DISPLAY_NAME === 'string' ? REGION_DISPLAY_NAME : '';
	const deployedAt = typeof DEPLOYED_AT === 'string' ? DEPLOYED_AT : null;
	meta.textContent = `${region ? `${region}への` : ''}反映日時: ${formatDateTime(deployedAt)}`;

	const list = document.getElementById('version-history');
	for (const v of versions) {
		const li = document.createElement('li');
		const head = document.createElement('div');
		head.className = 'head';
		appendText(head, 'span', 'num', v.version);
		appendText(head, 'span', 'date', v.date);
		li.appendChild(head);
		appendText(li, 'p', 'summary', v.summary);
		if (v.migration) appendText(li, 'p', 'migration', `DBの更新あり（${v.migration}）`);
		list.appendChild(li);
	}
}

loadVersions();
