#!/usr/bin/env node
/**
 * 既にデプロイ済みの地域の地図に、別の市区町村を追加する（例: 横浜市旭区の地図に横浜市緑区を追加）。
 * 地域ID・URL・D1は変えず、境界データを1つのファイルにまとめ、D1に流すSQLを作る。
 *
 *   npm run add-municipality -- --region 14112-asahi --city 横浜市緑区 --cityCode 14113
 *
 * 書き換えるのはリポジトリ内のファイルだけで、D1への適用やデプロイは行わない。適用の手順と、
 * 合わせて見直す wrangler.jsonc の設定は README「既存の地域に市区町村を追加する」参照。
 * 繰り返し実行しても結果は同じ。e-Statへのネットワーク到達性が必要（取得済みならキャッシュを使う）。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { buildAddMunicipalitySql, mergeBoundary } from './lib/add-municipality.mjs';
import { fetchChomeBoundary, fetchCityBoundary } from './lib/estat-boundary.mjs';
import { computeCenterFromGeoJson } from './lib/geojson-bbox.mjs';
import { assignChomeAreaIds } from './lib/geo.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

const { values: args } = parseArgs({
	options: { region: { type: 'string' }, city: { type: 'string' }, cityCode: { type: 'string' } },
});
if (!args.region || !args.city || !/^\d{5}$/.test(args.cityCode ?? '')) {
	console.error('使い方: npm run add-municipality -- --region <地域ID> --city <e-StatのCITY_NAME> --cityCode <5桁市区町村コード>');
	process.exit(1);
}
const { region, city: cityName, cityCode } = args;

const dir = path.join(REPO_ROOT, 'regions', region);
const publicDir = path.join(REPO_ROOT, 'public', 'data', 'regions', region);
const metaPath = path.join(dir, 'meta.json');
for (const p of [metaPath, path.join(dir, 'boundary.geojson'), path.join(dir, 'boundary_chome.geojson')]) {
	if (!existsSync(p)) {
		console.error(`エラー: ${path.relative(REPO_ROOT, p)} がありません（エリア境界のある既存の地域を指定してください）`);
		process.exit(1);
	}
}
const meta = readJson(metaPath);
if (meta.cityCode === cityCode) {
	console.error(`エラー: ${cityName}（${cityCode}）は、この地域の元の市区町村です`);
	process.exit(1);
}

// 追加分だけのファイルはキャッシュに置く（リポジトリには統合後の境界データとSQLだけを残す）
const outDir = path.join(REPO_ROOT, '.cache', 'add-municipality', cityCode);
const { areas, warnings } = fetchCityBoundary({ cityCode, cityName, outDir });
const { geojson: chome, warnings: chomeWarnings, renamed } = fetchChomeBoundary({ cityCode, cityName, outDir });
if (renamed.length > 0) {
	// 区画側の町名もそろえる必要がある（issue#42）。該当する市区町村を追加するときに対応する
	console.error(`エラー: ${cityName}には同じ名前のエリアが${renamed.length}件あり、このスクリプトは未対応です（README「同じ名前のエリアの番号付け」参照）`);
	process.exit(1);
}
const block = readJson(path.join(outDir, 'boundary.geojson'));
const { chomeAreaIdByAreaId, warnings: spatialWarnings } = assignChomeAreaIds(block.features, chome.features);

for (const [name, added] of [
	['boundary.geojson', block],
	['boundary_chome.geojson', chome],
]) {
	const merged = mergeBoundary(readJson(path.join(dir, name)), added, cityCode);
	const text = JSON.stringify(merged);
	writeFileSync(path.join(dir, name), text);
	writeFileSync(path.join(publicDir, name), text);
	console.log(`${name}: ${added.features.length}件を追加（合計${merged.features.length}件、${(text.length / 1e6).toFixed(1)}MB）`);
	if (name === 'boundary.geojson') console.log(`  全体の中心（MAP_CENTER_LAT / LNG の目安）: ${computeCenterFromGeoJson(merged).join(', ')}`);
}

const sqlPath = path.join(dir, `add-${cityCode}.sql`);
writeFileSync(sqlPath, buildAddMunicipalitySql({ cityName, cityCode, areas, chomeAreaIdByAreaId }));
meta.addedMunicipalities = [...(meta.addedMunicipalities ?? []).filter((m) => m.cityCode !== cityCode), { cityName, cityCode }];
writeFileSync(metaPath, JSON.stringify(meta, null, 2));

console.log(`${path.relative(REPO_ROOT, sqlPath)} を作成しました（${areas.length}区画・世帯数${areas.reduce((s, a) => s + a.num_households, 0)}）`);
const all = [...warnings, ...chomeWarnings, ...spatialWarnings];
console.log(`\n確認事項${all.length}件（うち空間結合${spatialWarnings.length}件）`);
for (const w of all.filter((w) => !w.includes('世帯数が0です'))) console.log(`  ${w}`);
console.log('\nD1への適用・wrangler.jsonc の見直し・デプロイは README「既存の地域に市区町村を追加する」参照。');
