// 「設定」メニューの内容（端末ごと。localStorage に保存）。地図（app.js）と設定画面（settings.js）で共用する。
// 色・コメントの種類の選択肢は /config.js（worker/config.ts）にあるので、その後に読み込むこと。
const SETTINGS_KEY = 'bm_posting_settings';
const INITIAL_FILTERS = [
	{ value: 'all', label: '(全体表示)' },
	{ value: 'map', label: '(地図表示)' },
	{ value: 'self', label: '自分の担当' },
];
// 地図の操作（区画情報の表示・ピンの追加）に割り当てる操作。2つに同じ操作は割り当てられない（app.js の「地図の操作」）
const MAP_GESTURES = [
	{ value: 'tap', label: '1タップ' },
	{ value: 'double', label: '2タップ' },
	{ value: 'longpress', label: '長押し（PCは右クリック）' },
];

function defaultSettings() {
	return {
		fillColor: ASSIGNED_FILL_COLORS[0].value,
		initialFilter: 'all',
		pollingStationVisible: true,
		// 非表示にする種類を持つ（あとから種類が増えたとき、増えた分は表示になるように）
		hiddenCommentCategories: [],
		areaInfoGesture: 'tap',
		pinGesture: 'longpress',
	};
}

/** 保存した設定を読む。未保存・不正な値の項目は初期設定にする */
function loadSettings() {
	const settings = defaultSettings();
	let saved = null;
	try {
		saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
	} catch {
		// 読めなければ初期設定のまま
	}
	if (!saved) return settings;
	if (ASSIGNED_FILL_COLORS.some((c) => c.value === saved.fillColor)) settings.fillColor = saved.fillColor;
	if (INITIAL_FILTERS.some((f) => f.value === saved.initialFilter)) settings.initialFilter = saved.initialFilter;
	if (typeof saved.pollingStationVisible === 'boolean') settings.pollingStationVisible = saved.pollingStationVisible;
	if (Array.isArray(saved.hiddenCommentCategories)) settings.hiddenCommentCategories = saved.hiddenCommentCategories;
	const isGesture = (v) => MAP_GESTURES.some((g) => g.value === v);
	if (isGesture(saved.areaInfoGesture) && isGesture(saved.pinGesture) && saved.areaInfoGesture !== saved.pinGesture) {
		settings.areaInfoGesture = saved.areaInfoGesture;
		settings.pinGesture = saved.pinGesture;
	}
	return settings;
}

/** 保存できたらtrue */
function saveSettings(settings) {
	try {
		localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
		return true;
	} catch {
		return false;
	}
}
