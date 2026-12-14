/**
 * 既にデプロイ済みの地域に、別の市区町村の区画・エリアを追加するための純粋関数
 * （scripts/add-municipality.mjs から使う。ファイルやネットワークには触らない）。
 */

/** area_id（e-Stat KEY_CODE）は先頭5桁が市区町村コード。 */
function belongsTo(feature, cityCode) {
	return String(feature.properties.area_id).startsWith(cityCode);
}

/**
 * 既存の境界データに、追加する市区町村のフィーチャを末尾に足す。既に入っている同じ市区町村の分は
 * 入れ替えるので、繰り返し実行しても重複しない。他の市区町村のフィーチャは内容も順序も変えない。
 * @param {string} cityCode 追加する市区町村の5桁コード
 */
export function mergeBoundary(base, added, cityCode) {
	const stray = added.features.find((f) => !belongsTo(f, cityCode));
	if (stray) throw new Error(`追加するデータに市区町村コード${cityCode}以外のarea_idがあります: ${stray.properties.area_id}`);
	return { ...base, features: [...base.features.filter((f) => !belongsTo(f, cityCode)), ...added.features] };
}

const escapeSql = (s) => String(s).replace(/'/g, "''");

/**
 * 既存DBに市区町村を追加するSQLを作る。
 *   1. areas に区画を追加する（既にある区画は変えない）
 *   2. 進行中タームがあれば、その term_data に追加した区画の行だけを、担当なし・実績0で作る。
 *      rev（変更番号）はタームの最大値＋1にして、画面同期（差分取得）で各端末に届くようにする。
 *      既存の区画の行は更新しない。完了済みタームには追加しない。
 * 繰り返し適用しても結果は同じ。新しいDBでは areas.sql・chome_area_id.sql の後に流せばよい。
 */
export function buildAddMunicipalitySql({ cityName, cityCode, areas, chomeAreaIdByAreaId, chunkSize = 200 }) {
	if (!/^\d{5}$/.test(cityCode)) throw new Error(`市区町村コードは5桁の数字で指定してください: ${cityCode}`);
	const lines = [
		`-- ${cityName}（${cityCode}）の区画を、既存の地域のDBに追加する（scripts/add-municipality.mjs で自動生成）。`,
		'-- この地域専用。他の地域のDBには適用しないこと。',
		`-- 対象: ${areas.length}区画 / ${new Set(chomeAreaIdByAreaId.values()).size}エリア`,
		'-- 既存の区画・担当・実績は変更しない。進行中タームには担当なし・実績0の行を追加する。',
	];
	for (let i = 0; i < areas.length; i += chunkSize) {
		lines.push('INSERT INTO areas (area_id, city, ward, town, chome, block, num_households, chome_area_id) VALUES');
		lines.push(
			areas
				.slice(i, i + chunkSize)
				.map((a) => {
					const chomeAreaId = chomeAreaIdByAreaId.get(a.area_id);
					if (!chomeAreaId) throw new Error(`area_id=${a.area_id} のエリアが決まっていません`);
					const text = [a.area_id, a.city, a.ward, a.town, a.chome, a.block].map((v) => `'${escapeSql(v)}'`).join(', ');
					return `  (${text}, ${Number(a.num_households)}, '${escapeSql(chomeAreaId)}')`;
				})
				.join(',\n'),
		);
		lines.push('ON CONFLICT(area_id) DO NOTHING;');
	}
	lines.push(
		'INSERT INTO term_data (term_id, area_id, area_manager_id, area_manager_name, assignee_id, assignee_name, distributed_total, distribution_rate, last_updated_at, rev, updated_by_name)',
		"SELECT t.term_id, a.area_id, NULL, '', NULL, '', 0, 0, NULL,",
		"  (SELECT COALESCE(MAX(rev), 0) + 1 FROM term_data WHERE term_id = (SELECT term_id FROM terms WHERE status = '進行中')), '地域追加'",
		'FROM areas a CROSS JOIN terms t',
		`WHERE t.status = '進行中' AND substr(a.area_id, 1, 5) = '${cityCode}'`,
		'  AND NOT EXISTS (SELECT 1 FROM term_data d WHERE d.term_id = t.term_id AND d.area_id = a.area_id);',
	);
	return lines.join('\n') + '\n';
}
