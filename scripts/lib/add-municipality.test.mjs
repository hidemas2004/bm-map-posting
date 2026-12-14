import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { buildAddMunicipalitySql, mergeBoundary } from './add-municipality.mjs';

const fc = (...ids) => ({ type: 'FeatureCollection', features: ids.map((id) => ({ type: 'Feature', properties: { area_id: id }, geometry: null })) });
const ids = (g) => g.features.map((f) => f.properties.area_id);

test('mergeBoundary: 既存分を変えずに末尾へ足し、繰り返しても重複しない', () => {
	const base = fc('141120002', '141120001');
	const added = fc('141130001', '141130002');
	const once = mergeBoundary(base, added, '14113');
	assert.deepEqual(ids(once), ['141120002', '141120001', '141130001', '141130002']);
	assert.deepEqual(mergeBoundary(once, added, '14113'), once);
	assert.equal(base.features.length, 2);
});

test('mergeBoundary: 別の市区町村のデータが混ざっていたら止める', () => {
	assert.throws(() => mergeBoundary(fc('141120001'), fc('141170001'), '14113'), /14113以外/);
});

function setup() {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE areas (area_id TEXT PRIMARY KEY, city TEXT, ward TEXT, town TEXT, chome TEXT, block TEXT, num_households INTEGER, chome_area_id TEXT);
		CREATE TABLE terms (term_id INTEGER PRIMARY KEY, status TEXT);
		CREATE TABLE term_data (id INTEGER PRIMARY KEY AUTOINCREMENT, term_id INTEGER, area_id TEXT, area_manager_id TEXT, area_manager_name TEXT,
			assignee_id TEXT, assignee_name TEXT, distributed_total INTEGER, distribution_rate REAL, last_updated_at TEXT, rev INTEGER, updated_by_name TEXT, UNIQUE(term_id, area_id));
		INSERT INTO areas VALUES ('141120001', '横浜市', '旭区', '川島町', '', '', 50, '14112001');
	`);
	return db;
}
const sql = buildAddMunicipalitySql({
	cityName: '横浜市緑区',
	cityCode: '14113',
	areas: ['1', '2', '3'].map((n) => ({ area_id: `14113000${n}`, city: '横浜市', ward: '緑区', town: "鴨居'町", chome: '', block: n, num_households: 10 })),
	chomeAreaIdByAreaId: new Map([['141130001', '14113001'], ['141130002', '14113001'], ['141130003', '14113002']]),
	chunkSize: 2,
});

test('buildAddMunicipalitySql: 進行中タームにだけ同じrevで行を足し、既存の行は変えない。繰り返しても同じ', () => {
	const db = setup();
	db.exec(`
		INSERT INTO terms VALUES (1, '完了'), (2, '進行中');
		INSERT INTO term_data VALUES (1, 1, '141120001', NULL, '', 'u', '甲', 9, 18, 'x', 99, '甲'), (2, 2, '141120001', 'u', '甲', 'u', '甲', 5, 10, 'x', 7, '甲');
	`);
	const before = db.prepare("SELECT * FROM term_data WHERE area_id LIKE '14112%'").all();
	db.exec(sql);
	const after = db.prepare('SELECT * FROM term_data ORDER BY id').all();
	assert.deepEqual(db.prepare("SELECT * FROM term_data WHERE area_id LIKE '14112%'").all(), before);
	const added = after.filter((r) => r.area_id.startsWith('14113'));
	assert.deepEqual(added.map((r) => [r.term_id, r.rev, r.assignee_id, r.distributed_total]), Array(3).fill([2, 8, null, 0]));
	assert.deepEqual(db.prepare("SELECT chome_area_id FROM areas WHERE ward = '緑区' ORDER BY area_id").all().map((r) => r.chome_area_id), ['14113001', '14113001', '14113002']);
	db.exec(sql);
	assert.deepEqual(db.prepare('SELECT * FROM term_data ORDER BY id').all(), after);
});

test('buildAddMunicipalitySql: 進行中タームが無ければ地域マスタだけ追加する', () => {
	const db = setup();
	db.exec(sql);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM areas').get().n, 4);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM term_data').get().n, 0);
});
