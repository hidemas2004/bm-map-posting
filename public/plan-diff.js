// 計画文書（public/plans.html）の差分計算と、保存時の「変更内容の要約」の案づくり。
// 画面（plans.js）とテスト（scripts/lib/plan-diff.test.mjs）の両方から読む、DOMに依存しない純粋関数だけを置く。

/**
 * 行単位の差分（最長共通部分列）。
 * 戻り値は { type: 'same' | 'add' | 'del', text } の配列（新しい文書の並び順。削除行は元の位置に入る）。
 * 前後の共通部分を先に除くので、通常の編集（一部だけ変更）では計算量は変更部分の大きさで決まる。
 */
export function diffLines(oldText, newText) {
	const a = splitLines(oldText);
	const b = splitLines(newText);

	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}

	const result = [];
	for (let i = 0; i < start; i++) result.push({ type: 'same', text: a[i] });

	const midA = a.slice(start, endA);
	const midB = b.slice(start, endB);
	const n = midA.length;
	const m = midB.length;
	if (n * m > 4_000_000) {
		// 大きすぎる変更は丸ごと置き換えとして扱う（画面が固まらないように）
		for (const text of midA) result.push({ type: 'del', text });
		for (const text of midB) result.push({ type: 'add', text });
	} else {
		// lcs[i][j] = midA[i..] と midB[j..] の最長共通部分列の長さ
		const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
		for (let i = n - 1; i >= 0; i--) {
			for (let j = m - 1; j >= 0; j--) {
				lcs[i][j] = midA[i] === midB[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
			}
		}
		let i = 0;
		let j = 0;
		while (i < n && j < m) {
			if (midA[i] === midB[j]) {
				result.push({ type: 'same', text: midA[i] });
				i++;
				j++;
			} else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
				result.push({ type: 'del', text: midA[i++] });
			} else {
				result.push({ type: 'add', text: midB[j++] });
			}
		}
		while (i < n) result.push({ type: 'del', text: midA[i++] });
		while (j < m) result.push({ type: 'add', text: midB[j++] });
	}

	for (let i = endA; i < a.length; i++) result.push({ type: 'same', text: a[i] });
	return result;
}

function splitLines(text) {
	const s = String(text ?? '').replace(/\r\n?/g, '\n');
	if (s === '') return [];
	return (s.endsWith('\n') ? s.slice(0, -1) : s).split('\n');
}

const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
// 文書中のファイル参照（worker/plans.ts の fileUrl と同じ形）。先頭が ! なら画像
const FILE_REF_RE = /(!?)\[[^\]]*\]\(\s*(\/plans\/file\/[^)\s]+)/g;

/** 見出しの文字列（#を除く）。見出しでなければ null */
export function headingOf(line) {
	const m = HEADING_RE.exec(line);
	return m ? m[2].trim() : null;
}

/** 文書中の画像・添付ファイルの参照（URLの一覧。同じURLが複数あればその数だけ） */
export function fileRefsOf(text) {
	const images = [];
	const files = [];
	for (const m of String(text ?? '').matchAll(FILE_REF_RE)) {
		(m[1] ? images : files).push(m[2]);
	}
	return { images, files };
}

/** 表の数（区切り行 |---|---| の数で数える） */
export function tableCountOf(text) {
	let count = 0;
	for (const line of splitLines(text)) {
		if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)) count++;
	}
	return count;
}

/** a にあって b に無いものの数（重複は数として扱う） */
function countMissing(a, b) {
	const rest = new Map();
	for (const x of b) rest.set(x, (rest.get(x) ?? 0) + 1);
	let missing = 0;
	for (const x of a) {
		const c = rest.get(x) ?? 0;
		if (c > 0) rest.set(x, c - 1);
		else missing++;
	}
	return missing;
}

/**
 * 変更内容の要約の案（保存時のダイアログに下書きとして出す）。
 * 例: 「『配布計画』『日程』を変更（+5行/−2行）。画像を1件追加。表を1件追加。」
 *   - 変更した節: 追加した行は新しい文書の、削除した行は元の文書の、直前にある見出し。見出しより前の行は「冒頭」。
 *   - 見出しそのものを追加・削除した場合は「『○○』を追加」「『○○』を削除」とする。
 *   - 画像・添付ファイル・表は、文書全体の数の増減で数える。
 * isFirst が真（まだ版が無い）なら「初版を作成」とする。
 */
export function suggestSummary(oldText, newText, { isFirst = false } = {}) {
	if (isFirst) return '初版を作成';
	const diff = diffLines(oldText, newText);

	let added = 0;
	let removed = 0;
	// 追加行は新しい文書の、削除行は元の文書の、直前の見出しの節に数える
	let oldSection = '冒頭';
	let newSection = '冒頭';
	const changedSections = [];
	const addedHeadings = [];
	const removedHeadings = [];
	const noteSection = (name) => {
		if (!changedSections.includes(name)) changedSections.push(name);
	};
	for (const d of diff) {
		const h = headingOf(d.text);
		if (d.type === 'same') {
			if (h) oldSection = newSection = h;
			continue;
		}
		if (d.type === 'add') {
			added++;
			if (h) {
				addedHeadings.push(h);
				newSection = h;
			} else if (d.text.trim() !== '') {
				noteSection(newSection);
			}
		} else {
			removed++;
			if (h) {
				removedHeadings.push(h);
				oldSection = h;
			} else if (d.text.trim() !== '') {
				noteSection(oldSection);
			}
		}
	}

	if (added === 0 && removed === 0) return '変更なし';

	const quote = (names) => names.map((n) => `『${n}』`).join('');
	const parts = [];
	// 見出しの文言だけを変えた（同じ数の見出しを削除・追加した）場合は、名前の変更として書く
	const renamed = [];
	const addedOnly = [...addedHeadings];
	const removedOnly = [];
	for (const h of removedHeadings) {
		const idx = addedOnly.indexOf(h);
		if (idx >= 0) addedOnly.splice(idx, 1);
		else removedOnly.push(h);
	}
	const renamedTo = new Map();
	while (addedOnly.length > 0 && removedOnly.length > 0) {
		const from = removedOnly.shift();
		const to = addedOnly.shift();
		renamed.push(`『${from}』を『${to}』に変更`);
		renamedTo.set(from, to);
	}
	if (renamed.length > 0) parts.push(renamed.join('、'));
	if (addedOnly.length > 0) parts.push(`${quote(addedOnly)}を追加`);
	if (removedOnly.length > 0) parts.push(`${quote(removedOnly)}を削除`);

	// 追加・削除した節の中身の変更は書かない。名前を変えた節は新しい名前で書く
	const touched = [];
	for (const name of changedSections) {
		const shownName = renamedTo.get(name) ?? name;
		if (addedOnly.includes(shownName) || removedOnly.includes(shownName) || touched.includes(shownName)) continue;
		touched.push(shownName);
	}
	if (touched.length > 0) {
		const shown = touched.slice(0, 3);
		const more = touched.length > 3 ? `ほか${touched.length - 3}節` : '';
		parts.push(`${quote(shown)}${more}を変更`);
	}

	let sentence = parts.length > 0 ? parts.join('、') : '本文を変更';
	sentence += `（+${added}行/−${removed}行）。`;

	const oldRefs = fileRefsOf(oldText);
	const newRefs = fileRefsOf(newText);
	const counts = [
		['画像', countMissing(newRefs.images, oldRefs.images), countMissing(oldRefs.images, newRefs.images)],
		['ファイル', countMissing(newRefs.files, oldRefs.files), countMissing(oldRefs.files, newRefs.files)],
	];
	const tableDelta = tableCountOf(newText) - tableCountOf(oldText);
	counts.push(['表', Math.max(tableDelta, 0), Math.max(-tableDelta, 0)]);
	for (const [label, plus, minus] of counts) {
		if (plus > 0) sentence += `${label}を${plus}件追加。`;
		if (minus > 0) sentence += `${label}を${minus}件削除。`;
	}
	return sentence;
}
