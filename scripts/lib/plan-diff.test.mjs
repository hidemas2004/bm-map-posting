import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, fileRefsOf, headingOf, suggestSummary, tableCountOf } from '../../public/plan-diff.js';

test('diffLines: 変更なし', () => {
	assert.deepEqual(diffLines('a\nb\n', 'a\nb\n'), [
		{ type: 'same', text: 'a' },
		{ type: 'same', text: 'b' },
	]);
});

test('diffLines: 追加・削除・変更', () => {
	const d = diffLines('a\nb\nc', 'a\nB\nc\nd');
	assert.deepEqual(d, [
		{ type: 'same', text: 'a' },
		{ type: 'del', text: 'b' },
		{ type: 'add', text: 'B' },
		{ type: 'same', text: 'c' },
		{ type: 'add', text: 'd' },
	]);
});

test('diffLines: 空の文書から・空の文書へ', () => {
	assert.deepEqual(diffLines('', 'x'), [{ type: 'add', text: 'x' }]);
	assert.deepEqual(diffLines('x\n', ''), [{ type: 'del', text: 'x' }]);
	assert.deepEqual(diffLines('a\r\nb', 'a\nb'), [
		{ type: 'same', text: 'a' },
		{ type: 'same', text: 'b' },
	]);
});

test('headingOf', () => {
	assert.equal(headingOf('## 配布計画'), '配布計画');
	assert.equal(headingOf('# 計画 #'), '計画');
	assert.equal(headingOf('#見出しでない'), null);
	assert.equal(headingOf('本文'), null);
});

test('fileRefsOf / tableCountOf', () => {
	const text = '![地図](/plans/file/assets%2Fa%2Fmap.png)\n[資料.pdf](/plans/file/%E8%B3%87.pdf)\n[外部](https://example.com)\n|a|b|\n|---|---|\n|1|2|\n';
	assert.deepEqual(fileRefsOf(text), {
		images: ['/plans/file/assets%2Fa%2Fmap.png'],
		files: ['/plans/file/%E8%B3%87.pdf'],
	});
	assert.equal(tableCountOf(text), 1);
	assert.equal(tableCountOf('| :--- | ---: |'), 1);
	assert.equal(tableCountOf('---'), 0);
});

test('suggestSummary: 初版・変更なし', () => {
	assert.equal(suggestSummary('', '# 計画', { isFirst: true }), '初版を作成');
	assert.equal(suggestSummary('# 計画\n本文', '# 計画\n本文'), '変更なし');
});

test('suggestSummary: 節の中の変更', () => {
	const before = '# 計画\n\n## 日程\n12月1日\n\n## 配布計画\n南藤沢\n';
	const after = '# 計画\n\n## 日程\n12月2日\n\n## 配布計画\n南藤沢\n大鋸\n';
	assert.equal(suggestSummary(before, after), '『日程』『配布計画』を変更（+2行/−1行）。');
});

test('suggestSummary: 節の追加と画像・表', () => {
	const before = '# 計画\n本文\n';
	const after = '# 計画\n本文\n\n## 地図\n![地図](/plans/file/assets%2Fx%2Fm.png)\n\n|a|b|\n|---|---|\n|1|2|\n';
	assert.equal(suggestSummary(before, after), '『地図』を追加（+7行/−0行）。画像を1件追加。表を1件追加。');
});

test('suggestSummary: 見出しの名前変更と節の削除、ファイルの削除', () => {
	const before = '# 計画\n## 旧名\nあ\n## 資料\n- [a.pdf](/plans/file/a.pdf)\n';
	const after = '# 計画\n## 新名\nあ\n';
	assert.equal(
		suggestSummary(before, after),
		'『旧名』を『新名』に変更、『資料』を削除（+1行/−3行）。ファイルを1件削除。',
	);
});

test('suggestSummary: 名前を変えた節の中身も変えた場合は新しい名前で書く', () => {
	const before = '# 計画\n## 旧名\nあ\n## 日程\nい\n';
	const after = '# 計画\n## 新名\nう\n## 日程\nい\n';
	assert.equal(suggestSummary(before, after), '『旧名』を『新名』に変更、『新名』を変更（+2行/−2行）。');
});
