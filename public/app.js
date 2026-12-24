const MAP_VIEW_FILTER = '__map_view__'; // 担当者フィルタの特殊値。選択時は全区画を境界線のみ（塗りつぶしなし）で表示する。

const session = requireSession();
// ヘッダにログイン中のユーザー名を表示する（フィルタの右）
const currentUserButton = document.getElementById('current-user-name');
currentUserButton.textContent = session.user.name ?? '';

// ヘッダの担当者フィルタ・チェックボックス（投票所・コメントフィルタ）・現在地ボタンの表示状態は、
// バーガーメニュー内リンク（履歴一覧等）へ遷移して戻ってきた際もページがリロードされ
// JSの状態が失われるため、sessionStorageに保存して復元する（キーは session.js の UI_STATE_KEY）。
// 保存済みの状態がないとき（地図を新しく開いたとき）は「設定」メニューの初期状態にする。
function loadSavedUiState() {
	try {
		const raw = sessionStorage.getItem(UI_STATE_KEY);
		return raw ? JSON.parse(raw) : null;
	} catch {
		return null;
	}
}
const savedUiState = loadSavedUiState();
const settings = loadSettings();
const assignedFillColor = ASSIGNED_FILL_COLORS.find((c) => c.value === settings.fillColor).color;
const initialAssigneeFilter = { all: '', map: MAP_VIEW_FILTER, self: session.user.user_id }[settings.initialFilter];
// 読み込み中に地図を動かしても正しい状態が保存されるよう、ピンの読み込みを待たずに設定する
document.getElementById('polling-station-toggle').checked =
	savedUiState?.pollingStationVisible ?? settings.pollingStationVisible;

const state = {
	terms: [],
	currentTermId: null,
	viewOnly: false,
	termDataByAreaId: new Map(),
	maxRev: 0, // 受け取った区画データの最大の変更番号（画面同期用。syncChanges 参照）
	termDataLoadedAt: 0, // 区画データを全件取得した時刻（ms）。端末キャッシュの有効期限の起点（「区画データの端末キャッシュ」参照）
	activeUsers: [],
	watchId: null,
	gpsMarker: null,
	assigneeFilter: savedUiState?.assigneeFilter ?? initialAssigneeFilter, // ''=全体表示、MAP_VIEW_FILTER=地図表示、それ以外はuser_id
	pollingStations: [], // 検索用（loadPollingStationsで取得した生データ）
	comments: new Map(), // comment_id -> comment（issue#24。全ターム共通データなのでterm切替の影響を受けない）
	// 表示中のカテゴリ集合（空＝表示しない）。保存済み状態があればそれを復元し、なければ「設定」の初期状態にする。
	commentFilterCategories: new Set(
		savedUiState?.commentFilterCategories ??
			COMMENT_CATEGORIES.map((c) => c.value).filter((v) => !settings.hiddenCommentCategories.includes(v)),
	),
	trackId: null, // 記録中のtrack_id（nullなら未記録）
	trackWatchId: null,
	trackBuffer: [], // サーバー未送信の座標点
	trackLastKept: null, // 間引き後に最後に保存対象にした座標点
	trackLatest: null, // 精度条件を満たした最新の座標点（間引きで捨てた点を含む）
	trackFlushTimer: null,
	trackPolyline: null, // 記録中にリアルタイム描画するpolyline
	wakeLock: null,
};

function escapeHtml(str) {
	return String(str).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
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

function currentTerm() {
	return state.terms.find((t) => t.term_id === state.currentTermId) ?? null;
}

/** rowと同じエリア（chome_area_id）に属する全区画の世帯数合計 */
function areaHouseholdsFor(row) {
	let total = 0;
	for (const r of state.termDataByAreaId.values()) {
		if (r.chome_area_id === row.chome_area_id) total += r.num_households;
	}
	return total;
}

/** rowと同じエリア（chome_area_id）に属する全区画の累計配布世帯数合計 */
function areaDistributedFor(row) {
	let total = 0;
	for (const r of state.termDataByAreaId.values()) {
		if (r.chome_area_id === row.chome_area_id) total += r.distributed_total;
	}
	return total;
}

function areaTitle(row) {
	let title = row.city;
	if (row.ward) title += ` ${row.ward}`;
	if (row.town) title += ` ${row.town}`;
	if (row.chome) title += `${row.chome}丁目`;
	if (row.block) title += ` ${row.block}区画`;
	return title;
}

// ---- 地図初期化 ----

// バーガーメニュー内リンク（別ページ）から戻った場合、保存済みのズーム・中心位置があれば
// それを初期表示に使う（無ければ地域設定のデフォルト）。
const map = L.map('map').setView(savedUiState?.mapCenter ?? MAP_INITIAL_CENTER, savedUiState?.mapZoom ?? MAP_INITIAL_ZOOM);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
	attribution: '&copy; OpenStreetMap contributors',
}).addTo(map);
map.on('moveend', () => saveUiState());

let geoLayer = null;
let chomeLayer = null;
let pollingStationLayer = null;
const commentLayerGroup = L.layerGroup();
const trackQueryLayerGroup = L.layerGroup();
// 記録終了直後、地図に残しておく直描きpolyline置き場。記録中はmapに直接addToし、
// STOP時にここへ移し替える（軌跡照会の「消去」でまとめて消せるようにするため）。
const liveTrackLayerGroup = L.layerGroup();

function weightForZoom(baseWeight) {
	const zoomDiff = map.getZoom() - MAP_INITIAL_ZOOM;
	return Math.max(MIN_BOUNDARY_WEIGHT, baseWeight + zoomDiff * ZOOM_WEIGHT_FACTOR);
}

/** 担当者フィルタ選択中の行が「ハイライト対象（＝グレーアウトしない）」かどうか */
function matchesAssigneeFilter(row, filter) {
	if (!filter || filter === MAP_VIEW_FILTER) return true; // 全体表示・地図表示＝フィルタなし
	return row.assignee_id === filter;
}

/** 配布計画の対象（予定配布エリア）か。区画担当が設定済みの区画のみが対象（worker/records.ts と同じ判定）。 */
function isPlannedRow(row) {
	return Boolean(row.assignee_id);
}

function styleForArea(areaId) {
	if (state.assigneeFilter === MAP_VIEW_FILTER) {
		return {
			color: UNASSIGNED_BOUNDARY_COLOR,
			weight: weightForZoom(UNASSIGNED_BOUNDARY_WEIGHT),
			fillOpacity: 0,
		};
	}

	const row = state.termDataByAreaId.get(areaId);
	if (!row) {
		return {
			color: UNASSIGNED_BOUNDARY_COLOR,
			weight: weightForZoom(UNASSIGNED_BOUNDARY_WEIGHT),
			fillOpacity: 0,
		};
	}

	// 世帯数0のエリアは担当者設定・配布記録の対象外。フィルタ状態に関わらず常にグレー固定。
	if (row.num_households === 0) {
		return {
			color: UNASSIGNED_BOUNDARY_COLOR,
			weight: weightForZoom(UNASSIGNED_BOUNDARY_WEIGHT),
			fillColor: ZERO_HOUSEHOLD_FILL_COLOR,
			fillOpacity: ZERO_HOUSEHOLD_FILL_OPACITY,
		};
	}

	// 担当者フィルタで特定の担当者が選ばれている場合、その担当者以外の区画はすべてグレーでマスクする。
	if (!matchesAssigneeFilter(row, state.assigneeFilter)) {
		return {
			color: UNASSIGNED_BOUNDARY_COLOR,
			weight: weightForZoom(UNASSIGNED_BOUNDARY_WEIGHT),
			fillColor: MASKED_FILL_COLOR,
			fillOpacity: MASKED_FILL_OPACITY,
		};
	}

	// 区画担当が未設定の区画は配布計画外（エリア担当の有無は問わない）。フィルタ状態に関わらず常にグレー固定。
	// サーバー側で「実績が1以上の区画には必ず区画担当がいる」ことを保証しているため、ここに実績のある区画は来ない。
	if (!isPlannedRow(row)) {
		return {
			color: UNASSIGNED_BOUNDARY_COLOR,
			weight: weightForZoom(UNASSIGNED_BOUNDARY_WEIGHT),
			fillColor: NON_TARGET_FILL_COLOR,
			fillOpacity: NON_TARGET_FILL_OPACITY,
		};
	}

	// 区画担当あり・実績0は塗りなし（境界線のみ）。実績が1枚でも入れば「設定」で選んだ色（初期設定は青）で塗る。
	if (row.distributed_total === 0) {
		return {
			color: ASSIGNED_BOUNDARY_COLOR,
			weight: weightForZoom(ASSIGNED_BOUNDARY_WEIGHT),
			fillOpacity: 0,
		};
	}
	const progress = Math.min(
		Math.max((row.distribution_rate - RATE_FOR_MIN_OPACITY) / (RATE_FOR_MAX_OPACITY - RATE_FOR_MIN_OPACITY), 0),
		1.0,
	);
	const opacity = MIN_FILL_OPACITY + (MAX_FILL_OPACITY - MIN_FILL_OPACITY) * progress;
	return {
		color: ASSIGNED_BOUNDARY_COLOR,
		weight: weightForZoom(ASSIGNED_BOUNDARY_WEIGHT),
		fillColor: assignedFillColor,
		fillOpacity: opacity,
	};
}

function redrawStyles() {
	if (!geoLayer) return;
	geoLayer.eachLayer((layer) => layer.setStyle(styleForArea(layer.feature.properties.area_id)));
	if (chomeLayer) chomeLayer.setStyle({ weight: weightForZoom(CHOME_BOUNDARY_WEIGHT) });
}

map.on('zoomend', redrawStyles);

/**
 * ヘッダの全世帯数・実績/予定枚数を集計・表示する。
 * 全世帯数のみ担当者フィルタの影響を受けない。実績・予定枚数は担当者フィルタに連動し、
 * 特定の担当者を選ぶとその担当者分のみの計になる。
 * 実績率(③)の分母は予定枚数(④)、予定率(⑤)の分母は全世帯数(①)。
 */
function updateHeaderStats() {
	let totalHouseholds = 0;
	let plannedHouseholds = 0;
	let distributed = 0;

	for (const row of state.termDataByAreaId.values()) {
		totalHouseholds += row.num_households;
	}

	for (const row of state.termDataByAreaId.values()) {
		if (!matchesAssigneeFilter(row, state.assigneeFilter)) continue;
		if (!isPlannedRow(row)) continue; // 予定配布エリア(区画担当が設定済み)のみ集計
		plannedHouseholds += row.num_households;
		distributed += row.distributed_total;
	}

	const distributedRate = plannedHouseholds > 0 ? ((distributed / plannedHouseholds) * 100).toFixed(1) : '0.0';
	const plannedRate = totalHouseholds > 0 ? ((plannedHouseholds / totalHouseholds) * 100).toFixed(1) : '0.0';

	document.getElementById('stat-total-households').textContent = totalHouseholds.toLocaleString('ja-JP');
	document.getElementById('stat-distributed').textContent = distributed.toLocaleString('ja-JP');
	document.getElementById('stat-distributed-rate').textContent = `${distributedRate}%`;
	document.getElementById('stat-planned-households').textContent = plannedHouseholds.toLocaleString('ja-JP');
	document.getElementById('stat-planned-rate').textContent = `${plannedRate}%`;
}

function populateAssigneeFilterSelect() {
	const select = document.getElementById('assignee-filter');
	select.innerHTML = '';

	const optMapView = document.createElement('option');
	optMapView.value = MAP_VIEW_FILTER;
	optMapView.textContent = '(地図表示)';
	select.appendChild(optMapView);

	const optAll = document.createElement('option');
	optAll.value = '';
	optAll.textContent = '(全体表示)';
	select.appendChild(optAll);

	for (const user of state.activeUsers) {
		const option = document.createElement('option');
		option.value = user.user_id;
		option.textContent = user.name;
		select.appendChild(option);
	}

	// 復元した担当者がログイン不可になっていて選択肢にないときは、全体表示にする
	if (![...select.options].some((o) => o.value === state.assigneeFilter)) state.assigneeFilter = '';
	select.value = state.assigneeFilter;
	updateCurrentUserButton();
}

/** ログイン名のボタンを、自分の担当だけを表示している間は青くする */
function updateCurrentUserButton() {
	const active = state.assigneeFilter === session.user.user_id;
	currentUserButton.classList.toggle('active', active);
	currentUserButton.setAttribute('aria-pressed', String(active));
}

function setAssigneeFilter(value) {
	state.assigneeFilter = value;
	document.getElementById('assignee-filter').value = value;
	updateCurrentUserButton();
	redrawStyles();
	updateHeaderStats();
	saveUiState();
}

document.getElementById('assignee-filter').addEventListener('change', (e) => setAssigneeFilter(e.target.value));

// ログイン名を押すと自分の担当だけを表示し、もう一度押すと全体表示に戻す
currentUserButton.addEventListener('click', () => {
	setAssigneeFilter(state.assigneeFilter === session.user.user_id ? '' : session.user.user_id);
});

// 区画数が数千件規模の地域があり、デフォルトのSVGレンダラーだと区画ごとに個別のDOM要素
// （<path>）を作るため初期描画がメインスレッドを長時間占有し操作不能になる。1枚のcanvasに
// まとめて描画するCanvasレンダラーを共有で使い、これを避ける。
const boundaryRenderer = L.canvas();

async function loadBoundary() {
	const res = await fetch(BOUNDARY_GEOJSON_PATH);
	const geojson = await res.json();
	geoLayer = L.geoJSON(geojson, {
		renderer: boundaryRenderer,
		style: (feature) => styleForArea(feature.properties.area_id),
	}).addTo(map);
	// 区画のタップ等は、地図の操作の振り分け（handleMapGestureEvent）でまとめて扱う。
	// 区画のイベントはこのグループを経由してから地図へ伝わる（e.propagatedFrom が区画）。
	geoLayer.on('click dblclick contextmenu', (e) => handleMapGestureEvent(e, e.propagatedFrom));
}

/** 丁目単位の境界線を表示専用（太め・別色、クリック不可）で基本単位区レイヤーの上に重ねる。 */
async function loadChomeBoundary() {
	const res = await fetch(CHOME_BOUNDARY_GEOJSON_PATH);
	const geojson = await res.json();
	chomeLayer = L.geoJSON(geojson, {
		renderer: boundaryRenderer,
		interactive: false,
		style: () => ({
			color: CHOME_BOUNDARY_COLOR,
			weight: weightForZoom(CHOME_BOUNDARY_WEIGHT),
			fill: false,
		}),
	}).addTo(map);
}

/**
 * 投票所ピン（issue#13）。しずく型・紺色のdivIconマーカーをlayerGroupにまとめておき、
 * ヘッダの「投票所」チェックボックスON時のみmap.addTo()する。
 */
async function loadPollingStations() {
	const res = await apiFetch('/api/polling-stations');
	const stations = await res.json();
	state.pollingStations = stations;
	const markers = stations.map((s) => {
		const popup = document.createElement('div');
		popup.className = 'popup-content';
		const title = document.createElement('div');
		title.className = 'title';
		title.textContent = s.name;
		popup.appendChild(title);
		if (s.address) {
			const address = document.createElement('div');
			address.textContent = s.address;
			popup.appendChild(address);
		}
		const uncertainMark = s.location_uncertain ? '<span class="pin-uncertain-mark">?</span>' : '';
		const marker = L.marker([s.lat, s.lng], {
			icon: L.divIcon({
				className: '',
				html: `<div class="polling-station-pin" style="background:${POLLING_STATION_PIN_COLOR}">${uncertainMark}</div>`,
				iconSize: [22, 22],
				iconAnchor: [11, 22],
			}),
		}).bindPopup(popup);
		marker.pollingStation = s; // 検索結果からポップアップを開くための逆引き用
		return marker;
	});
	pollingStationLayer = L.layerGroup(markers);
}

function saveUiState() {
	sessionStorage.setItem(
		UI_STATE_KEY,
		JSON.stringify({
			assigneeFilter: state.assigneeFilter,
			pollingStationVisible: document.getElementById('polling-station-toggle').checked,
			commentFilterCategories: Array.from(state.commentFilterCategories),
			gpsActive: state.watchId !== null,
			trackQueryVisible: map.hasLayer(trackQueryLayerGroup),
			trackQueryFrom: trackQueryFromInput.value,
			trackQueryTo: trackQueryToInput.value,
			trackQueryUserId: trackQueryUserSelect.value,
			mapCenter: map.getCenter(),
			mapZoom: map.getZoom(),
		}),
	);
}

document.getElementById('polling-station-toggle').addEventListener('change', (e) => {
	// ピンの読み込み前なら、読み込み後に init() がチェックの状態どおりに表示する
	if (pollingStationLayer) {
		if (e.target.checked) pollingStationLayer.addTo(map);
		else map.removeLayer(pollingStationLayer);
	}
	saveUiState();
});

// ---- 地図コメント（issue#24） ----
// term/areaに紐付かない独立データ。地図上の任意地点で「設定」の「ピン（コメント）の追加」の操作
// （既定は長押し）をすると新規作成ポップアップを開く。操作の振り分けは「地図の操作」の節を参照。

async function loadComments() {
	const res = await apiFetch('/api/comments');
	const comments = await res.json();
	state.comments = new Map(comments.map((c) => [c.comment_id, c]));
	renderCommentMarkers();
}

function commentCategoryMeta(category) {
	return COMMENT_CATEGORIES.find((c) => c.value === category) ?? COMMENT_CATEGORIES[COMMENT_CATEGORIES.length - 1];
}

function commentPinColorFor(comment) {
	if (comment.category === 'other') return comment.pin_color || COMMENT_OTHER_PIN_COLORS[0];
	return commentCategoryMeta(comment.category).color;
}

const COMMENT_CATEGORY_SYMBOLS = { no_posting: 'X', poster_candidate: 'P', other: '!' };

function commentSymbolFor(comment) {
	return COMMENT_CATEGORY_SYMBOLS[comment.category] ?? '!';
}

function commentIconFor(comment) {
	return L.divIcon({
		className: '',
		html: `<div class="comment-pin" data-symbol="${commentSymbolFor(comment)}" style="background:${commentPinColorFor(comment)}"></div>`,
		iconSize: [22, 22],
		iconAnchor: [11, 22],
	});
}

function renderCommentMarkers() {
	commentLayerGroup.clearLayers();
	if (state.commentFilterCategories.size === 0) {
		if (map.hasLayer(commentLayerGroup)) map.removeLayer(commentLayerGroup);
		return;
	}
	for (const comment of state.comments.values()) {
		if (!state.commentFilterCategories.has(comment.category)) continue;
		const marker = L.marker([comment.lat, comment.lng], { icon: commentIconFor(comment) });
		marker.commentId = comment.comment_id; // 検索結果からポップアップを開くための逆引き用
		marker.bindPopup(buildCommentViewContent(comment, marker));
		commentLayerGroup.addLayer(marker);
	}
	if (!map.hasLayer(commentLayerGroup)) commentLayerGroup.addTo(map);
}

function populateCommentFilterCheckboxes() {
	const container = document.getElementById('comment-filter-checkboxes');
	container.innerHTML = '';
	for (const category of COMMENT_CATEGORIES) {
		const label = document.createElement('label');
		label.className = 'header-checkbox';
		const input = document.createElement('input');
		input.type = 'checkbox';
		input.checked = state.commentFilterCategories.has(category.value);
		input.addEventListener('change', () => {
			if (input.checked) state.commentFilterCategories.add(category.value);
			else state.commentFilterCategories.delete(category.value);
			renderCommentMarkers();
			saveUiState();
		});
		label.appendChild(input);
		label.appendChild(document.createTextNode(category.label));
		container.appendChild(label);
	}
}

// ---- 地図の操作（区画情報の表示・ピンの追加）の振り分け ----
// 「設定」で、区画情報の表示（settings.areaInfoGesture、既定は1タップ）とピン（コメント）の追加
// （settings.pinGesture、既定は長押し）に、それぞれ 1タップ(tap)／2タップ(double)／長押し(longpress) を
// 割り当てる（同じ操作は割り当てられない。settings-store.js）。
// - 1タップ=click。
// - 2タップ=PCはdblclick。スマホのダブルタップは、dblclickを出すかどうかがブラウザ・端末によって
//   まちまちで当てにできないため、タッチイベントから自前で検出する（setupMapTouchGestures）。
//   スマホでdblclickも届いた場合は、二重に開かないよう間引く。
// - 長押し=スマホは自前の検出（Leafletは長押しを標準サポートしない）、PCは右クリック（contextmenu）。
//   スマホの長押しでも端末によってcontextmenuが届くため、これも間引く。
// - 区画上のイベントは geoLayer（loadBoundary）から区画つきで届き、そのあと地図にも同じイベントが
//   届くので、地図側では処理済みのものを無視する。区画外（背景）では区画情報は開かず、ピンだけ。
//   自前で検出した操作は、座標から区画を求める（findAreaLayerAt）。
const MAP_LONG_PRESS_MS = 600;
const MAP_TOUCH_MOVE_TOLERANCE_PX = 12;
// 同じ操作がタッチの自前検出とブラウザのイベントの両方から届いたとき、後の方を無視する時間
const MAP_GESTURE_DEBOUNCE_MS = 500;
// ダブルタップとみなす、1回目と2回目のタップの間隔・距離
const MAP_DOUBLE_TAP_MS = 350;
const MAP_DOUBLE_TAP_DISTANCE_PX = 30;
// 長押し・ダブルタップのあとに届くclick（指を離したとき・2回目のタップ）を1タップとして扱わない時間
const MAP_TAP_IGNORE_AFTER_GESTURE_MS = 800;
// 1タップと2タップの両方を使う組み合わせでは、1タップをこの時間待ってから処理し、ダブルタップと区別する
const MAP_TAP_DELAY_MS = MAP_DOUBLE_TAP_MS;
const MAP_TAP_NEEDS_DELAY = [settings.areaInfoGesture, settings.pinGesture].includes('double') &&
	[settings.areaInfoGesture, settings.pinGesture].includes('tap');
const GESTURE_BY_EVENT_TYPE = { click: 'tap', dblclick: 'double', contextmenu: 'longpress' };
const lastGestureAt = { double: 0, longpress: 0 };
let pendingTapTimer = null;

function cancelPendingTap() {
	clearTimeout(pendingTapTimer);
	pendingTapTimer = null;
}

function runMapGesture(gesture, latlng, areaLayer) {
	if (gesture !== 'tap') {
		const now = Date.now();
		if (now - lastGestureAt[gesture] < MAP_GESTURE_DEBOUNCE_MS) return;
		lastGestureAt[gesture] = now;
		cancelPendingTap();
	}
	if (areaLayer && settings.areaInfoGesture === gesture) {
		openPopup(areaLayer);
	} else if (settings.pinGesture === gesture) {
		openPopupSeq++; // 同期の応答待ちの区画のポップアップがあれば、あとから開いてピンの画面を隠さないよう取り消す
		openCreateCommentPopup(latlng);
	}
}

function handleMapGestureEvent(e, areaLayer) {
	const original = e.originalEvent;
	if (e.type === 'contextmenu') L.DomEvent.preventDefault(original);
	if (original) {
		if (original._mapGestureHandled) return;
		original._mapGestureHandled = true;
		// 区画以外の線（GPS軌跡など、SVGで描かれクリックが地図へ伝わるもの）は、それ自身のポップアップに任せる
		if (!areaLayer && original.target?.closest?.('path.leaflet-interactive')) return;
	}
	const gesture = GESTURE_BY_EVENT_TYPE[e.type];
	if (gesture === 'tap') {
		const lastOther = Math.max(lastGestureAt.double, lastGestureAt.longpress);
		if (Date.now() - lastOther < MAP_TAP_IGNORE_AFTER_GESTURE_MS) return;
		if (MAP_TAP_NEEDS_DELAY) {
			cancelPendingTap();
			pendingTapTimer = setTimeout(() => {
				pendingTapTimer = null;
				runMapGesture('tap', e.latlng, areaLayer);
			}, MAP_TAP_DELAY_MS);
			return;
		}
	}
	runMapGesture(gesture, e.latlng, areaLayer);
}

/** latlng を含む区画のレイヤー（なければnull）。自前で検出した操作は区画のイベントを経由しないため、座標から求める。 */
function findAreaLayerAt(latlng) {
	if (!geoLayer) return null;
	const inRing = (ring) => {
		let inside = false;
		for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
			const a = ring[i];
			const b = ring[j];
			if (a.lat > latlng.lat !== b.lat > latlng.lat && latlng.lng < ((b.lng - a.lng) * (latlng.lat - a.lat)) / (b.lat - a.lat) + a.lng) {
				inside = !inside;
			}
		}
		return inside;
	};
	// Polygon は [外周, 穴...]、MultiPolygon は [[外周, 穴...], ...]（L.Polygon#getLatLngs の形）
	const inPolygon = (rings) => inRing(rings[0]) && !rings.slice(1).some(inRing);
	let found = null;
	geoLayer.eachLayer((layer) => {
		if (found || !layer.getBounds().contains(latlng)) return;
		const latlngs = layer.getLatLngs();
		const polygons = Array.isArray(latlngs[0]?.[0]) ? latlngs : [latlngs];
		if (polygons.some(inPolygon)) found = layer;
	});
	return found;
}

map.doubleClickZoom.disable();
map.on('click dblclick contextmenu', (e) => handleMapGestureEvent(e, null));

/** スマホの長押し・ダブルタップの検出 */
(function setupMapTouchGestures() {
	const container = map.getContainer();
	let longPressTimer = null;
	let touchStart = null; // { x, y, at, moved }
	let lastTap = null; // { x, y, at } 直前の（ダブルタップの1回目になりうる）タップ

	const latlngAt = (point) => map.containerPointToLatLng(map.mouseEventToContainerPoint({ clientX: point.x, clientY: point.y }));
	const runAt = (gesture, point) => {
		const latlng = latlngAt(point);
		runMapGesture(gesture, latlng, findAreaLayerAt(latlng));
	};

	function clearLongPress() {
		if (longPressTimer) clearTimeout(longPressTimer);
		longPressTimer = null;
	}

	container.addEventListener(
		'touchstart',
		(e) => {
			clearLongPress();
			touchStart = null;
			if (e.touches.length !== 1) {
				lastTap = null; // ピンチ等はダブルタップの途中とみなさない
				return;
			}
			// ピン・ポップアップ・ボタン・軌跡の線などの上では、地図の操作として扱わない
			if (e.target.closest?.('.leaflet-marker-icon, .leaflet-popup, .leaflet-control, path.leaflet-interactive')) return;
			const touch = e.touches[0];
			touchStart = { x: touch.clientX, y: touch.clientY, at: Date.now(), moved: false };
			const start = touchStart;
			longPressTimer = setTimeout(() => {
				longPressTimer = null;
				start.longPressed = true;
				lastTap = null;
				runAt('longpress', start);
			}, MAP_LONG_PRESS_MS);
		},
		{ passive: true },
	);

	container.addEventListener(
		'touchmove',
		(e) => {
			if (!touchStart) return;
			const touch = e.touches[0];
			if (Math.hypot(touch.clientX - touchStart.x, touch.clientY - touchStart.y) > MAP_TOUCH_MOVE_TOLERANCE_PX) {
				touchStart.moved = true;
				clearLongPress();
			}
		},
		{ passive: true },
	);

	container.addEventListener('touchend', (e) => {
		clearLongPress();
		const start = touchStart;
		touchStart = null;
		if (!start || start.moved || start.longPressed || e.touches.length > 0) {
			lastTap = null;
			return;
		}
		const now = Date.now();
		if (lastTap && now - lastTap.at <= MAP_DOUBLE_TAP_MS && Math.hypot(start.x - lastTap.x, start.y - lastTap.y) <= MAP_DOUBLE_TAP_DISTANCE_PX) {
			lastTap = null;
			runAt('double', start);
			return;
		}
		lastTap = { x: start.x, y: start.y, at: now };
	});

	container.addEventListener('touchcancel', () => {
		clearLongPress();
		touchStart = null;
		lastTap = null;
	});
})();

function buildCommentCategorySelectHTML(selectedCategory) {
	return COMMENT_CATEGORIES.map((c) => `<option value="${c.value}" ${c.value === selectedCategory ? 'selected' : ''}>${c.label}</option>`).join(
		'',
	);
}

function buildCommentColorPickerHTML(selectedColor) {
	return COMMENT_OTHER_PIN_COLORS.map(
		(color) => `
		<label class="comment-color-option">
			<input type="radio" name="comment-other-color" value="${color}" ${color === selectedColor ? 'checked' : ''}>
			<span class="comment-color-swatch" style="background:${color}"></span>
		</label>`,
	).join('');
}

function openCreateCommentPopup(latlng) {
	const popup = L.popup({ closeButton: true, maxWidth: 280 }).setLatLng(latlng);
	popup.setContent(buildCommentCreateContent(latlng, popup));
	popup.openOn(map);
}

function buildCommentCreateContent(latlng, popup) {
	const container = document.createElement('div');
	container.className = 'popup-content comment-edit';
	L.DomEvent.disableClickPropagation(container);

	const defaultCategory = COMMENT_CATEGORIES[0].value;
	container.innerHTML = `
		<div class="title">コメントを追加</div>
		<label class="comment-field">理由
			<select data-role="category-select">${buildCommentCategorySelectHTML(defaultCategory)}</select>
		</label>
		<div class="comment-color-picker" data-role="color-picker" style="display:${defaultCategory === 'other' ? 'flex' : 'none'};">
			${buildCommentColorPickerHTML(COMMENT_OTHER_PIN_COLORS[0])}
		</div>
		<label class="comment-field">メモ（任意）
			<textarea data-role="body-input" rows="3" placeholder="任意記入"></textarea>
		</label>
		<p class="error" data-role="comment-error"></p>
		<div class="actions">
			<button type="button" data-action="cancel">キャンセル</button>
			<button type="button" data-action="save">追加する</button>
		</div>
	`;

	const categorySelect = container.querySelector('[data-role="category-select"]');
	const colorPicker = container.querySelector('[data-role="color-picker"]');
	categorySelect.addEventListener('change', () => {
		colorPicker.style.display = categorySelect.value === 'other' ? 'flex' : 'none';
	});

	container.querySelector('[data-action="cancel"]').addEventListener('click', () => {
		popup.remove();
	});

	container.querySelector('[data-action="save"]').addEventListener('click', async () => {
		const errorEl = container.querySelector('[data-role="comment-error"]');
		const category = categorySelect.value;
		const colorInput = container.querySelector('input[name="comment-other-color"]:checked');
		const pinColor = category === 'other' ? (colorInput ? colorInput.value : COMMENT_OTHER_PIN_COLORS[0]) : undefined;
		const bodyText = container.querySelector('[data-role="body-input"]').value.trim();

		errorEl.textContent = '';
		const res = await apiFetch('/api/comments', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ lat: latlng.lat, lng: latlng.lng, category, pin_color: pinColor, body: bodyText }),
		});
		const data = await res.json();
		if (!res.ok) {
			errorEl.textContent = data.error ?? '追加に失敗しました';
			return;
		}

		state.comments.set(data.comment_id, data);
		renderCommentMarkers();
		popup.remove();
	});

	return container;
}

function buildCommentViewContent(comment, marker) {
	const container = document.createElement('div');
	container.className = 'popup-content comment-view';
	L.DomEvent.disableClickPropagation(container);

	container.innerHTML = `
		<div class="title">${escapeHtml(commentCategoryMeta(comment.category).label)}</div>
		${comment.body ? `<p class="comment-body">${escapeHtml(comment.body)}</p>` : ''}
		<div class="row"><span>登録:</span><span>${escapeHtml(comment.created_by_name)} / ${new Date(comment.created_at).toLocaleString('ja-JP')}</span></div>
		<div class="row"><span>最終更新:</span><span>${escapeHtml(comment.updated_by_name)} / ${new Date(comment.updated_at).toLocaleString('ja-JP')}</span></div>
		<div class="actions">
			<button type="button" data-action="delete">削除する</button>
			<button type="button" data-action="edit">編集する</button>
		</div>
	`;

	container.querySelector('[data-action="edit"]').addEventListener('click', () => {
		marker.setPopupContent(buildCommentEditContent(comment, marker));
		marker.getPopup().update();
	});

	container.querySelector('[data-action="delete"]').addEventListener('click', async () => {
		if (!confirm('このコメントを削除しますか？')) return;
		const res = await apiFetch(`/api/comments/${comment.comment_id}`, { method: 'DELETE' });
		if (!res.ok) {
			const data = await res.json().catch(() => ({}));
			alert(data.error ?? '削除に失敗しました');
			return;
		}
		map.closePopup();
		state.comments.delete(comment.comment_id);
		renderCommentMarkers();
	});

	return container;
}

function buildCommentEditContent(comment, marker) {
	const container = document.createElement('div');
	container.className = 'popup-content comment-edit';
	L.DomEvent.disableClickPropagation(container);

	container.innerHTML = `
		<div class="title">コメントを編集</div>
		<label class="comment-field">理由
			<select data-role="category-select">${buildCommentCategorySelectHTML(comment.category)}</select>
		</label>
		<div class="comment-color-picker" data-role="color-picker" style="display:${comment.category === 'other' ? 'flex' : 'none'};">
			${buildCommentColorPickerHTML(comment.pin_color || COMMENT_OTHER_PIN_COLORS[0])}
		</div>
		<label class="comment-field">メモ（任意）
			<textarea data-role="body-input" rows="3" placeholder="任意記入">${escapeHtml(comment.body || '')}</textarea>
		</label>
		<p class="error" data-role="comment-error"></p>
		<div class="actions">
			<button type="button" data-action="cancel">キャンセル</button>
			<button type="button" data-action="save">更新する</button>
		</div>
	`;

	const categorySelect = container.querySelector('[data-role="category-select"]');
	const colorPicker = container.querySelector('[data-role="color-picker"]');
	categorySelect.addEventListener('change', () => {
		colorPicker.style.display = categorySelect.value === 'other' ? 'flex' : 'none';
	});

	container.querySelector('[data-action="cancel"]').addEventListener('click', () => {
		marker.setPopupContent(buildCommentViewContent(comment, marker));
		marker.getPopup().update();
	});

	container.querySelector('[data-action="save"]').addEventListener('click', async () => {
		const errorEl = container.querySelector('[data-role="comment-error"]');
		const category = categorySelect.value;
		const colorInput = container.querySelector('input[name="comment-other-color"]:checked');
		const pinColor = category === 'other' ? (colorInput ? colorInput.value : COMMENT_OTHER_PIN_COLORS[0]) : undefined;
		const bodyText = container.querySelector('[data-role="body-input"]').value.trim();

		errorEl.textContent = '';
		const res = await apiFetch(`/api/comments/${comment.comment_id}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ category, pin_color: pinColor, body: bodyText }),
		});
		const data = await res.json();
		if (!res.ok) {
			errorEl.textContent = data.error ?? '更新に失敗しました';
			return;
		}

		state.comments.set(data.comment_id, data);
		renderCommentMarkers();
		map.closePopup();
	});

	return container;
}

// ---- ポップアップ ----
// ポップアップ内のボタン/セレクト操作がクリックとして地図側に伝播すると、Leafletの
// 「ポップアップ外クリックで自動クローズ」機構が反応して閉じてしまうため、
// 生成した要素は必ず disableClickPropagation で地図への伝播を止める。

// ---- 画面同期（他の人・端末の更新の反映） ----
// 区画データの各行は変更番号(rev)を持つ（migrations/0015_term_data_rev.sql）。画面は受け取った最大の
// rev（state.maxRev）を覚えておき、区画を開く直前と画面に戻ったときに、それより新しい行だけを
// 取得して反映する（GET /api/term-data/changes）。自分の保存結果は state に反映するが maxRev は進めない
// （その間に他の人が付けた番号を取りこぼさないため。自分の行が次回もう一度返ってくるだけで害はない）。

function applyRows(rows) {
	if (!Array.isArray(rows) || rows.length === 0) return;
	for (const r of rows) state.termDataByAreaId.set(r.area_id, r);
	redrawStyles();
	updateHeaderStats();
	scheduleSaveTermCache();
}

/**
 * 他の人の更新を取得して反映する。他の人が新タームを開始していた（見ていた進行中タームが終わった）
 * 場合は知らせて表示を切り替え、'term-changed' を返す。通信に失敗しても手元のデータのまま続ける
 * （保存時の変更番号の確認で、古いデータのままの上書きは防がれる）。
 */
async function syncChanges() {
	const termId = state.currentTermId;
	if (!termId) return;
	const res = await apiFetch(`/api/term-data/changes?term_id=${termId}&since=${state.maxRev}`);
	if (!res.ok) return;
	const data = await res.json();
	if (termId !== state.currentTermId) return;
	// サーバーの最大の変更番号が手元より小さい＝DBが巻き戻った（バックアップから戻した等）。
	// 手元（端末キャッシュ）の内容は当てにならないので全件を取り直す。
	if (typeof data.max_rev === 'number' && data.max_rev < state.maxRev) {
		await loadTermDataFull(termId);
		return;
	}
	applyRows(data.rows);
	for (const r of data.rows ?? []) state.maxRev = Math.max(state.maxRev, r.rev ?? 0);

	const viewing = currentTerm();
	const active = data.active_term;
	if (viewing && viewing.status === '進行中' && (!active || active.term_id !== viewing.term_id)) {
		map.closePopup();
		alert(
			active
				? `新しいターム「${active.term_name}」が開始されました。表示を切り替えます。`
				: `ターム「${viewing.term_name}」は終了しました。表示を更新します。`,
		);
		await loadTerms();
		return 'term-changed';
	}
}

/** 区画にポップアップを結び付けて開く。Leaflet標準の「クリックで開く」は外し、必ず openPopup（同期後）経由で開く。 */
function bindAreaPopup(layer, content) {
	layer.bindPopup(content);
	layer.off('click', layer._openPopup, layer);
	layer.openPopup();
}

let openPopupSeq = 0;

async function openPopup(layer) {
	// 同期の応答待ちの間に別の区画をタップした場合、古い方は開かない
	const seq = ++openPopupSeq;
	const result = await syncChanges();
	if (result === 'term-changed' || seq !== openPopupSeq) return;
	const areaId = layer.feature.properties.area_id;
	const row = state.termDataByAreaId.get(areaId);
	const content = row ? buildPopupContent(row, layer) : buildNoDataPopup(layer.feature.properties);
	bindAreaPopup(layer, content);
}

/** 保存時に他の人が先に更新していた（409 conflict）場合: 最新の内容で表示し直し、何が変わったかを知らせる。 */
function showConflict(layer, oldRow, data) {
	applyRows(data.rows);
	const latest = state.termDataByAreaId.get(oldRow.area_id) ?? oldRow;
	const changes = [];
	if (oldRow.distributed_total !== latest.distributed_total) {
		changes.push(`区画累計配布 ${oldRow.distributed_total} → ${latest.distributed_total}世帯`);
	}
	if ((oldRow.assignee_name || '未担当') !== (latest.assignee_name || '未担当')) {
		changes.push(`区画担当 ${oldRow.assignee_name || '未担当'} → ${latest.assignee_name || '未担当'}`);
	}
	if ((oldRow.area_manager_name || '未設定') !== (latest.area_manager_name || '未設定')) {
		changes.push(`エリア担当 ${oldRow.area_manager_name || '未設定'} → ${latest.area_manager_name || '未設定'}`);
	}
	const content = buildPopupContent(latest, layer);
	const banner = document.createElement('p');
	banner.className = 'conflict-banner';
	banner.textContent =
		`${data.error ?? '他の人が先にこの区画を更新しました'}` +
		(changes.length ? `（${changes.join('、')}）` : '') +
		'。保存されていないので、必要ならもう一度操作してください。';
	content.insertBefore(banner, content.children[1] ?? null);
	layer.setPopupContent(content);
	layer.getPopup().update();
}

function buildNoDataPopup(props) {
	const div = document.createElement('div');
	div.className = 'popup-content';
	div.innerHTML = `<div class="title">${areaTitle(props)}</div>
		<p>選択中のタームにこのエリアのデータがありません。</p>`;
	L.DomEvent.disableClickPropagation(div);
	return div;
}

function buildPopupContent(row, layer) {
	const container = document.createElement('div');
	container.className = 'popup-content';
	L.DomEvent.disableClickPropagation(container);

	const isZeroHousehold = row.num_households === 0;
	const isNonTarget = !isPlannedRow(row);
	const canEditAreaManager = !state.viewOnly && !isZeroHousehold;
	const canEditAssignee = !state.viewOnly && !isZeroHousehold;
	const canRecordDistribution = !state.viewOnly && !isZeroHousehold && !isNonTarget;
	// 「自分が担当」: ドロップダウンを開かずにワンタップで自分を区画担当にする（すでに自分なら出さない）
	const canAssignSelf = canEditAssignee && row.assignee_id !== session.user.user_id;

	const areaHouseholds = areaHouseholdsFor(row);
	const areaDistributed = areaDistributedFor(row);
	const areaRateDisplay = (areaHouseholds > 0 ? (areaDistributed / areaHouseholds) * 100 : 0).toFixed(1);
	const areaBarWidth = Math.min(Number(areaRateDisplay), 100);

	// 残りは「世帯数 − 累計配布」。世帯数を超えて配った場合は0とする
	const areaRemaining = Math.max(0, areaHouseholds - areaDistributed);
	const remaining = Math.max(0, row.num_households - row.distributed_total);

	const rateDisplay = row.distribution_rate.toFixed(1);
	const barWidth = Math.min(row.distribution_rate, 100);

	container.innerHTML = `
		<div class="title">${areaTitle(row)}</div>
		<div class="assignee-row">
			<span>エリア担当: ${row.area_manager_name || '未設定'}</span>
			${canEditAreaManager ? '<button type="button" data-action="edit-area-manager">変更</button>' : ''}
		</div>
		${!isZeroHousehold && isNonTarget ? '<p class="zero-household-note">区画担当が未設定のため、配布記録の対象外です。区画担当を設定すると記録できます。</p>' : ''}
		<div class="assignee-row">
			<span>区画担当: ${row.assignee_name || '未担当'}</span>
			${
				canEditAssignee
					? `<span class="assignee-actions">${
							canAssignSelf ? '<button type="button" data-action="assign-self">自分が担当</button>' : ''
						}<button type="button" data-action="edit-assignee">変更</button></span>`
					: ''
			}
		</div>
		${isZeroHousehold ? '<p class="zero-household-note">世帯数が0のため、エリア担当設定・担当者設定・配布記録の対象外です。</p>' : ''}
		<div class="row"><span>エリア世帯数:</span><span>${areaHouseholds.toLocaleString('ja-JP')} 世帯</span></div>
		<div class="row"><span>区画世帯数:</span><span>${row.num_households.toLocaleString('ja-JP')} 世帯</span></div>
		<div class="row"><span>エリア累計配布:</span><span><b>${areaDistributed.toLocaleString('ja-JP')}</b>世帯(${areaRateDisplay}%)</span></div>
		<div class="rate-bar-outer"><div class="rate-bar-inner" style="width:${areaBarWidth}%"></div></div>
		<div class="row"><span>区画累計配布:</span><span><b>${row.distributed_total.toLocaleString('ja-JP')}</b>世帯(${rateDisplay}%)</span></div>
		<div class="rate-bar-outer"><div class="rate-bar-inner" style="width:${barWidth}%"></div></div>
		<div class="row remaining-row"><span>エリア残: <b>${areaRemaining.toLocaleString('ja-JP')}</b>世帯</span><span>区画残: <b>${remaining.toLocaleString('ja-JP')}</b>世帯</span></div>
		<div class="assignee-row">
			<span>最終更新: ${row.last_updated_at ? new Date(row.last_updated_at).toLocaleString('ja-JP') : '未記録'}</span>
			${isZeroHousehold ? '' : '<button type="button" data-action="show-history">履歴</button>'}
		</div>
	`;

	container.querySelector('[data-action="show-history"]')?.addEventListener('click', () => openAreaHistory(row));

	if (canRecordDistribution) {
		const form = document.createElement('div');
		form.className = 'record-form';
		form.innerHTML = `
			<label class="delta-field">今回の配布枚数:
				<input type="number" step="1" placeholder="枚数" data-role="delta-input">
			</label>
			<div class="delta-buttons">
				<span class="sign-toggle" role="group" aria-label="加算・減算の切り替え">
					<button type="button" data-sign="1" aria-label="プラス（加算）">＋</button><button type="button" data-sign="-1" aria-label="マイナス（減算）">−</button>
				</span>
				<button type="button" class="round" data-step="10">10</button>
				<button type="button" class="round" data-step="5">5</button>
				<button type="button" class="round" data-step="1">1</button>
				<button type="button" class="round clear" data-action="clear-delta">クリア</button>
			</div>
			<span class="hint">※ −にすると減算されます</span>
			<p class="error" data-role="record-error"></p>
			<div class="actions">
				<button type="button" data-action="cancel-record">キャンセル</button>
				<button type="button" data-action="submit-record">記録する</button>
			</div>
		`;
		container.appendChild(form);
		setupDeltaButtons(form);

		form.querySelector('[data-action="cancel-record"]').addEventListener('click', () => layer.closePopup());

		const submitButton = form.querySelector('[data-action="submit-record"]');
		const submitRecord = async () => {
			const input = form.querySelector('[data-role="delta-input"]');
			const errorEl = form.querySelector('[data-role="record-error"]');
			const delta = parseInt(input.value, 10);
			if (!Number.isFinite(delta) || delta === 0) {
				errorEl.textContent = '枚数を入力してください';
				return;
			}
			errorEl.textContent = '';
			// 累計が世帯数を超える場合は確認してから記録する（超えた分の配布率は100%を超えて表示される）。
			// 手元の累計が古くて画面で気付けなかった場合は、サーバーが over_households を返すので、そこで確認して送り直す。
			let allowOver = false;
			const localTotal = row.distributed_total + delta;
			if (localTotal > row.num_households) {
				if (!confirmOverHouseholds(localTotal, row.num_households)) return;
				allowOver = true;
			}
			// 区画担当が自分でない場合は、自分に変更するかを確認する（担当者一覧の実績は記録者ではなく区画担当に付くため）
			let takeOver = false;
			if (row.assignee_id !== session.user.user_id) {
				const choice = await askTakeOverAssignee(row.assignee_name);
				if (choice === 'cancel') return;
				takeOver = choice === 'take-over';
			}
			const send = (allow) =>
				apiFetch('/api/record', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						term_id: state.currentTermId,
						area_id: row.area_id,
						delta,
						expected_rev: row.rev ?? 0,
						allow_over_households: allow,
						take_over_assignee: takeOver,
					}),
				});
			let res = await send(allowOver);
			let data = await res.json();
			if (res.status === 400 && data.over_households) {
				if (!confirmOverHouseholds(data.new_total, data.num_households)) return;
				res = await send(true);
				data = await res.json();
			}
			if (res.status === 409 && data.conflict) {
				showConflict(layer, row, data);
				return;
			}
			if (!res.ok) {
				errorEl.textContent = data.error ?? '記録に失敗しました';
				return;
			}
			state.termDataByAreaId.set(row.area_id, data);
			redrawStyles();
			updateHeaderStats();
			scheduleSaveTermCache();
			layer.setPopupContent(buildPopupContent(data, layer));
			layer.getPopup().update();
			showRecordEffect(layer.getPopup(), delta, Math.max(0, data.num_households - data.distributed_total));
		};
		submitButton.addEventListener('click', async () => {
			// 二度押しで同じ枚数を続けて送らないよう、処理が終わるまで押せなくする
			submitButton.disabled = true;
			try {
				await submitRecord();
			} finally {
				submitButton.disabled = false;
			}
		});
	}

	if (canEditAssignee) {
		const editButton = container.querySelector('[data-action="edit-assignee"]');
		editButton.addEventListener('click', () => {
			layer.setPopupContent(buildAssigneeEditContent(row, layer));
			layer.getPopup().update();
		});
	}

	if (canAssignSelf) {
		const assignSelfButton = container.querySelector('[data-action="assign-self"]');
		assignSelfButton.addEventListener('click', async () => {
			// 他の人が担当している区画を、うっかり横取りしないよう確認する（未担当なら確認なし）
			if (row.assignee_id && !confirm(`区画担当を「${row.assignee_name}」さんから自分に変更します。よろしいですか？`)) {
				return;
			}
			assignSelfButton.disabled = true;
			const res = await apiFetch('/api/assignee', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					term_id: state.currentTermId,
					area_id: row.area_id,
					assignee_id: session.user.user_id,
					expected_rev: row.rev ?? 0,
				}),
			});
			const data = await res.json();
			if (res.status === 409 && data.conflict) {
				showConflict(layer, row, data);
				return;
			}
			if (!res.ok) {
				assignSelfButton.disabled = false;
				alert(data.error ?? '設定に失敗しました');
				return;
			}
			applyRows([data]);
			layer.setPopupContent(buildPopupContent(data, layer));
			layer.getPopup().update();
		});
	}

	if (canEditAreaManager) {
		const areaManagerEditButton = container.querySelector('[data-action="edit-area-manager"]');
		areaManagerEditButton.addEventListener('click', () => {
			layer.setPopupContent(buildAreaManagerEditContent(row, layer));
			layer.getPopup().update();
		});
	}

	return container;
}

/**
 * エリア担当を未設定にする前の確認。未設定にすると、エリア内の配布実績0の区画の区画担当も未設定に
 * 上書きされ配布計画外になる。配布実績のある区画は区画担当・実績とも残る（worker/records.ts の setAreaManager）。
 * 区画担当を外す区画が無い場合（もともと計画外）は確認しない。
 */
function confirmClearAreaManager(row) {
	let clearCount = 0;
	let keepCount = 0;
	for (const r of state.termDataByAreaId.values()) {
		if (r.chome_area_id !== row.chome_area_id || !r.assignee_id) continue;
		if (r.distributed_total > 0) keepCount++;
		else clearCount++;
	}
	if (clearCount === 0) return true;
	let message = `エリア担当を未設定にすると、エリア内の区画${clearCount}件の区画担当も未設定になり、配布計画外になります。`;
	if (keepCount > 0) {
		message += `\n配布実績のある区画${keepCount}件は、区画担当と実績をそのまま残します。`;
	}
	return confirm(`${message}\nよろしいですか？`);
}

function buildAreaManagerEditContent(row, layer) {
	// 楽観的排他制御用: この画面を開いた時点で手元にあるエリア内の区画の変更番号の最大値
	let expectedAreaRev = 0;
	for (const r of state.termDataByAreaId.values()) {
		if (r.chome_area_id === row.chome_area_id) expectedAreaRev = Math.max(expectedAreaRev, r.rev ?? 0);
	}
	const container = document.createElement('div');
	container.className = 'popup-content assignee-edit';
	L.DomEvent.disableClickPropagation(container);

	const options = ['<option value="">未設定</option>']
		.concat(state.activeUsers.map((u) => `<option value="${u.user_id}">${u.name}</option>`))
		.join('');

	container.innerHTML = `
		<div class="title">エリア担当を設定</div>
		<p class="hint">同じエリア(丁目)内の全区画に反映され、各区画の区画担当も同じ人に置き換わります。未設定にすると、エリア内の区画担当も未設定になり、配布計画外になります。配布実績のある区画は、どちらの場合も区画担当がそのまま残ります。</p>
		<select data-role="area-manager-select">${options}</select>
		<p class="error" data-role="area-manager-error"></p>
		<div class="actions">
			<button type="button" data-action="cancel">キャンセル</button>
			<button type="button" data-action="save">設定する</button>
		</div>
	`;
	container.querySelector('[data-role="area-manager-select"]').value = row.area_manager_id ?? '';

	container.querySelector('[data-action="cancel"]').addEventListener('click', () => {
		layer.setPopupContent(buildPopupContent(row, layer));
		layer.getPopup().update();
	});
	container.querySelector('[data-action="save"]').addEventListener('click', async () => {
		const select = container.querySelector('[data-role="area-manager-select"]');
		const errorEl = container.querySelector('[data-role="area-manager-error"]');
		if (!select.value && !confirmClearAreaManager(row)) return;
		const res = await apiFetch('/api/area-manager', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				term_id: state.currentTermId,
				area_id: row.area_id,
				area_manager_id: select.value || null,
				expected_rev: expectedAreaRev,
			}),
		});
		const data = await res.json();
		if (res.status === 409 && data.conflict) {
			showConflict(layer, row, data);
			return;
		}
		if (!res.ok) {
			errorEl.textContent = data.error ?? '設定に失敗しました';
			return;
		}
		// 同一エリア内の区画がまとめて更新されるので、応答に含まれるエリア内の全区画の最新行を反映する
		applyRows(data.rows);
		// エリア担当の設定完了直後に配布記入フォーム付きのポップアップが自動で開くと、
		// 意図せず配布実績を入力してしまいやすいため、ここではポップアップを閉じるだけにする(issue#11)。
		layer.closePopup();
	});

	return container;
}

function buildAssigneeEditContent(row, layer) {
	const container = document.createElement('div');
	container.className = 'popup-content assignee-edit';
	L.DomEvent.disableClickPropagation(container);

	// 実績が1以上の区画は未担当にできない（サーバー側 setAssignee でも拒否する）ため、選択肢から外す
	const hasResult = row.distributed_total > 0;
	const options = (hasResult ? [] : ['<option value="">未担当（配布計画外）</option>'])
		.concat(state.activeUsers.map((u) => `<option value="${u.user_id}">${u.name}</option>`))
		.join('');

	container.innerHTML = `
		<div class="title">区画担当を設定</div>
		${hasResult ? '<p class="hint">配布実績があるため未担当にはできません（実績を0に戻すと未担当にできます）。</p>' : ''}
		<select data-role="assignee-select">${options}</select>
		<p class="error" data-role="assignee-error"></p>
		<div class="actions">
			<button type="button" data-action="cancel">キャンセル</button>
			<button type="button" data-action="save">設定する</button>
		</div>
	`;
	container.querySelector('[data-role="assignee-select"]').value = row.assignee_id ?? '';

	container.querySelector('[data-action="cancel"]').addEventListener('click', () => {
		layer.setPopupContent(buildPopupContent(row, layer));
		layer.getPopup().update();
	});
	container.querySelector('[data-action="save"]').addEventListener('click', async () => {
		const select = container.querySelector('[data-role="assignee-select"]');
		const errorEl = container.querySelector('[data-role="assignee-error"]');
		const res = await apiFetch('/api/assignee', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				term_id: state.currentTermId,
				area_id: row.area_id,
				assignee_id: select.value || null,
				expected_rev: row.rev ?? 0,
			}),
		});
		const data = await res.json();
		if (res.status === 409 && data.conflict) {
			showConflict(layer, row, data);
			return;
		}
		if (!res.ok) {
			errorEl.textContent = data.error ?? '設定に失敗しました';
			return;
		}
		state.termDataByAreaId.set(row.area_id, data);
		redrawStyles();
		updateHeaderStats();
		scheduleSaveTermCache();
		layer.setPopupContent(buildPopupContent(data, layer));
		layer.getPopup().update();
	});

	return container;
}

/**
 * 配布枚数の入力ボタン（＋／−・10・5・1・クリア）。ボタンは数字フィールドを書き換えるだけで、記録する枚数は
 * フィールドの値で決まる（キーボードで直接入力してもよい）。＋／−はフィールドの数字全体の符号を表す。
 */
function setupDeltaButtons(form) {
	const input = form.querySelector('[data-role="delta-input"]');
	const signButtons = form.querySelectorAll('button[data-sign]');
	let sign = 1;
	// 空のまま−にした直後は、次にキーボードで入力された数を負数にする（1文字目で「-」が付き、続きはそのまま入力できる）
	let negateNextInput = false;

	const setSign = (next) => {
		sign = next;
		form.querySelector('.delta-buttons').classList.toggle('minus', sign < 0); // 10・5・1の色（＋は青、−は赤）
		for (const b of signButtons) b.setAttribute('aria-pressed', String(Number(b.dataset.sign) === sign));
	};
	const currentValue = () => parseInt(input.value, 10) || 0;
	const armNegate = () => {
		negateNextInput = sign < 0 && currentValue() === 0;
	};

	for (const b of signButtons) {
		b.addEventListener('click', () => {
			setSign(Number(b.dataset.sign));
			const value = currentValue();
			if (value !== 0) input.value = String(sign * Math.abs(value));
			armNegate();
		});
	}
	for (const b of form.querySelectorAll('button[data-step]')) {
		b.addEventListener('click', () => {
			input.value = String(currentValue() + sign * Number(b.dataset.step));
			negateNextInput = false;
		});
	}
	form.querySelector('[data-action="clear-delta"]').addEventListener('click', () => {
		input.value = '';
		armNegate();
	});
	input.addEventListener('input', () => {
		const value = currentValue();
		if (value === 0) return; // 空・「-」だけの入力途中では＋／−を変えない
		if (negateNextInput && value > 0) input.value = String(-value);
		negateNextInput = false;
		setSign(currentValue() < 0 ? -1 : 1);
	});
	setSign(1);
}

// 記録できたことを知らせる丸を出すペイン。開いたままのポップアップ（z-index 700）より手前に重ね、操作は妨げない
const recordEffectPane = map.createPane('recordEffect');
recordEffectPane.style.zIndex = '710';
recordEffectPane.style.pointerEvents = 'none';

/**
 * 記録した枚数（＋15・−5など）と残りの世帯数を、ポップアップに重ねて同じくらいの大きさの丸で表示し、
 * 区画の位置へ縮めて消す（動きは style.css の record-effect）。
 */
function showRecordEffect(popup, delta, remaining) {
	const kind = delta > 0 ? 'plus' : 'minus';
	const text = `${delta > 0 ? '＋' : '−'}${Math.abs(delta)}`;
	// map.getSize() は、ヘッダの折り返しで地図の高さが変わる前の値のことがあるので、実際の大きさを見る
	const mapRect = map.getContainer().getBoundingClientRect();
	const popupRect = popup.getElement().querySelector('.leaflet-popup-content-wrapper').getBoundingClientRect();
	// 丸の中心はポップアップの中心。大きさはポップアップの長い方の辺に合わせ、地図からはみ出す場合は地図に収める
	const size = Math.round(
		Math.min(Math.max(popupRect.width, popupRect.height), mapRect.width - 20, mapRect.height - 20),
	);
	const center = L.point(
		popupRect.left + popupRect.width / 2 - mapRect.left,
		popupRect.top + popupRect.height / 2 - mapRect.top,
	);
	// 縮める先（区画の位置）は、丸の中心から --dx, --dy だけ離れた点
	const target = map.latLngToContainerPoint(popup.getLatLng());
	const marker = L.marker(map.containerPointToLatLng(center), {
		pane: 'recordEffect',
		interactive: false,
		keyboard: false,
		icon: L.divIcon({
			className: '',
			html:
				`<div class="record-effect ${kind}${text.length > 4 ? ' long' : ''}" style="--size:${size}px;--dx:${target.x - center.x}px;--dy:${target.y - center.y}px">` +
				`<span class="delta">${text}</span>` +
				`<span class="remaining">残り${remaining.toLocaleString('ja-JP')}世帯</span></div>`,
			iconSize: [size, size],
			iconAnchor: [size / 2, size / 2],
		}),
	}).addTo(map);
	// animationend は画面が隠れると来ないことがあるため、時間で消す（style.css のアニメーションの長さと合わせる）
	setTimeout(() => marker.remove(), 1100);
}

function confirmOverHouseholds(newTotal, numHouseholds) {
	return confirm(
		`記録すると区画の累計配布が ${newTotal.toLocaleString('ja-JP')} 枚になり、` +
			`世帯数（${numHouseholds.toLocaleString('ja-JP')} 世帯）を超えます。\n` +
			'世帯数を超えていますが、更新してよいですか？',
	);
}

/**
 * 他の人が担当の区画に記録するときの確認。選択に応じて 'take-over'（変更して記録）・
 * 'keep'（変更せずに記録）・'cancel' を返す。3択なので confirm() ではなくモーダルで出す。
 */
function askTakeOverAssignee(assigneeName) {
	const modal = document.getElementById('take-over-modal');
	document.getElementById('take-over-message').textContent =
		`この区画の担当者は${assigneeName}です。区画担当者をあなたに変更しますか？`;
	modal.classList.add('show');
	return new Promise((resolve) => {
		for (const button of modal.querySelectorAll('button[data-choice]')) {
			button.onclick = () => {
				modal.classList.remove('show');
				resolve(button.dataset.choice);
			};
		}
	});
}

// ---- 区画の更新履歴（ポップアップの「履歴」） ----

const areaHistoryModal = document.getElementById('area-history-modal');
let areaHistorySeq = 0;

/** UTCのISO日時を、日本時間の「yy-mm-dd」「hh:mm:ss」に分ける */
function toJstDateTime(iso) {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return { date: '-', time: '-' };
	const s = new Date(d.getTime() + 9 * 60 * 60 * 1000).toISOString();
	return { date: s.slice(2, 10), time: s.slice(11, 19) };
}

function buildAreaHistoryRow(h) {
	const tr = document.createElement('tr');
	const addCell = (text, className = '') => {
		const td = document.createElement('td');
		td.textContent = text;
		td.className = className;
		tr.appendChild(td);
	};
	const { date, time } = toJstDateTime(h.updated_at);
	addCell(date);
	addCell(time);
	addCell(h.user_name, 'wrap');
	if (h.kind === 'record') {
		addCell(h.delta > 0 ? `+${h.delta}` : String(h.delta), h.delta > 0 ? 'delta-plus' : 'delta-minus');
	} else {
		const suffix = h.via === 'area_manager' ? '（エリア担当の設定）' : '';
		addCell(`担当: ${h.old_assignee_name || '未担当'} → ${h.new_assignee_name || '未担当'}${suffix}`, 'wrap');
	}
	return tr;
}

async function openAreaHistory(row) {
	// 応答待ちの間に別の区画の履歴を開いた場合、古い応答は捨てる
	const seq = ++areaHistorySeq;
	const tbody = document.getElementById('area-history-tbody');
	const showMessage = (text) => {
		tbody.innerHTML = '<tr><td colspan="4" class="empty-row"></td></tr>';
		tbody.querySelector('td').textContent = text;
	};
	document.getElementById('area-history-title').textContent = `${areaTitle(row)} 履歴`;
	showMessage('読み込み中…');
	areaHistoryModal.classList.add('show');
	areaHistoryModal.querySelector('.history-table-wrap').scrollTo(0, 0);

	const params = new URLSearchParams({ term_id: state.currentTermId, area_id: row.area_id });
	const res = await apiFetch(`/api/area-history?${params}`);
	const data = await res.json();
	if (seq !== areaHistorySeq) return;
	if (!res.ok) {
		showMessage(data.error ?? '履歴の取得に失敗しました');
		return;
	}
	if (data.length === 0) {
		showMessage('履歴がありません');
		return;
	}
	tbody.replaceChildren(...data.map(buildAreaHistoryRow));
}

document.getElementById('area-history-close').addEventListener('click', () => areaHistoryModal.classList.remove('show'));
areaHistoryModal.addEventListener('click', (e) => {
	if (e.target === areaHistoryModal) areaHistoryModal.classList.remove('show');
});

// ---- ターム管理 ----

async function loadTerms() {
	const res = await apiFetch('/api/terms');
	state.terms = await res.json();

	const select = document.getElementById('term-select');
	select.innerHTML = '';
	for (const term of state.terms) {
		const option = document.createElement('option');
		option.value = String(term.term_id);
		option.textContent = `${term.term_name}${term.status === '進行中' ? '' : '（完了）'}`;
		select.appendChild(option);
	}

	if (state.terms.length === 0) return;

	const inProgress = state.terms.find((t) => t.status === '進行中');
	const defaultTerm = inProgress ?? state.terms[0];
	select.value = String(defaultTerm.term_id);
	await selectTerm(defaultTerm.term_id);
}

async function selectTerm(termId) {
	state.currentTermId = termId;
	const term = currentTerm();
	state.viewOnly = !term || term.status !== '進行中';
	document.getElementById('view-only-badge').classList.toggle('show', state.viewOnly);

	// 端末に保存した区画データがあれば、それを表示してから差分だけを取得する（全件取得はD1の読み取り行数が多い）
	const cached = await readTermCache(termId);
	if (termId !== state.currentTermId) return;
	if (cached) {
		state.termDataByAreaId = new Map(cached.rows.map((r) => [r.area_id, r]));
		state.maxRev = cached.max_rev;
		state.termDataLoadedAt = cached.loaded_at;
		redrawStyles();
		updateHeaderStats();
		// 通信に失敗しても保存した内容のまま続ける（保存時の変更番号の確認で、古い内容での上書きは防がれる）
		await syncChanges().catch(() => {});
		return;
	}
	await loadTermDataFull(termId);
}

/** 指定タームの区画データを全件取得して表示し、端末に保存する。 */
async function loadTermDataFull(termId) {
	const res = await apiFetch(`/api/term-data?term_id=${termId}`);
	const rows = await res.json();
	if (termId !== state.currentTermId || !Array.isArray(rows)) return;
	state.termDataByAreaId = new Map(rows.map((r) => [r.area_id, r]));
	state.maxRev = rows.reduce((m, r) => Math.max(m, r.rev ?? 0), 0);
	state.termDataLoadedAt = Date.now();
	redrawStyles();
	updateHeaderStats();
	scheduleSaveTermCache();
}

// ---- 区画データの端末キャッシュ ----
// 地図を開くたびに全区画（藤沢で約5,500件）を取得すると、D1の無料枠（1日500万行の読み取り）の大半を
// 使ってしまう。そこで取得した区画データと最大の変更番号(rev)を端末（IndexedDB）に保存し、次に開いたときは
// それを表示してから GET /api/term-data/changes で差分だけを取得する。
// 次の場合は保存した内容を使わずに全件を取り直す:
//   - 保存した版（DEPLOYED_VERSION_ID）と今の版が違う（デプロイのたびに取り直す。DBの手作業での変更は
//     デプロイと組で行うので、これで反映される）
//   - 全件取得から TERM_CACHE_MAX_AGE_MS 以上たった（変更番号に表れない変更への保険）
//   - サーバーの最大の変更番号が手元より小さい（syncChanges 参照）
// 保存するのは表示中の1ターム分だけ。IndexedDB が使えない環境（一部のプライベートブラウズ等）では毎回全件を取得する。

const TERM_CACHE_DB_NAME = 'bm_posting_cache';
const TERM_CACHE_STORE = 'term_data';
const TERM_CACHE_KEY = 'current';
const TERM_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TERM_CACHE_SAVE_DELAY_MS = 2000;

let termCacheDbPromise = null;
function openTermCacheDb() {
	if (!termCacheDbPromise) {
		termCacheDbPromise = new Promise((resolve) => {
			try {
				const req = indexedDB.open(TERM_CACHE_DB_NAME, 1);
				req.onupgradeneeded = () => req.result.createObjectStore(TERM_CACHE_STORE);
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => resolve(null);
				req.onblocked = () => resolve(null);
			} catch {
				resolve(null);
			}
		});
	}
	return termCacheDbPromise;
}

async function readTermCache(termId) {
	try {
		const db = await openTermCacheDb();
		if (!db) return null;
		const entry = await new Promise((resolve) => {
			const req = db.transaction(TERM_CACHE_STORE, 'readonly').objectStore(TERM_CACHE_STORE).get(TERM_CACHE_KEY);
			req.onsuccess = () => resolve(req.result ?? null);
			req.onerror = () => resolve(null);
		});
		if (
			!entry ||
			entry.term_id !== termId ||
			entry.version_id !== DEPLOYED_VERSION_ID ||
			!Array.isArray(entry.rows) ||
			typeof entry.max_rev !== 'number' ||
			!(Date.now() - entry.loaded_at < TERM_CACHE_MAX_AGE_MS)
		) {
			return null;
		}
		return entry;
	} catch {
		return null;
	}
}

let termCacheSaveTimer = null;
/** 区画データを変えたら呼ぶ。続けて変わることが多いので、少し待ってからまとめて保存する。 */
function scheduleSaveTermCache() {
	clearTimeout(termCacheSaveTimer);
	termCacheSaveTimer = setTimeout(saveTermCacheNow, TERM_CACHE_SAVE_DELAY_MS);
}

async function saveTermCacheNow() {
	clearTimeout(termCacheSaveTimer);
	termCacheSaveTimer = null;
	const termId = state.currentTermId;
	if (!termId || !state.termDataLoadedAt) return;
	try {
		const db = await openTermCacheDb();
		if (!db) return;
		db.transaction(TERM_CACHE_STORE, 'readwrite').objectStore(TERM_CACHE_STORE).put(
			{
				term_id: termId,
				version_id: DEPLOYED_VERSION_ID,
				loaded_at: state.termDataLoadedAt,
				max_rev: state.maxRev,
				rows: [...state.termDataByAreaId.values()],
			},
			TERM_CACHE_KEY,
		);
	} catch {
		// 保存できなくても次回全件を取得するだけなので無視する
	}
}

document.getElementById('term-select').addEventListener('change', (e) => {
	map.closePopup();
	selectTerm(Number(e.target.value));
});

// ---- GPS ----

function stopGpsWatch() {
	if (state.watchId !== null) {
		navigator.geolocation.clearWatch(state.watchId);
		state.watchId = null;
	}
	gpsButton.classList.remove('active');
	if (state.gpsMarker) {
		map.removeLayer(state.gpsMarker);
		state.gpsMarker = null;
	}
}

const gpsButton = document.getElementById('gps-button');

// 位置情報の取得失敗を知らせ、使い方の「よくある質問」へ誘導する（位置情報の設定ミスによる問い合わせが
// 多いため）。alertではリンクを押せないのでconfirmで開くか尋ねる。err（GeolocationPositionError）が
// 無いときは、端末・ブラウザが位置情報に対応していない場合。
function notifyGeolocationError(err) {
	let reason;
	if (!err) {
		reason = 'この端末（ブラウザ）は位置情報に対応していません。';
	} else if (err.code === 1) {
		// PERMISSION_DENIED
		reason =
			'位置情報の利用が許可されていません。端末とブラウザの位置情報の設定を確認してください。\n以前にこのサイトで「許可しない」「ブロック」を押していると、確認されないまま失敗します。ブラウザの設定で、このサイトが拒否（許可しないサイト）になっていないか確認してください。';
	} else {
		// POSITION_UNAVAILABLE / TIMEOUT
		reason = '現在地を特定できませんでした。端末の位置情報がオンになっているか、屋外など電波の届く場所かを確認してください。';
	}
	if (confirm(`位置情報の取得に失敗しました。\n${reason}\n\n設定方法を「使い方 > よくある質問」で確認できます。開きますか？`)) {
		location.href = '/help.html#faq-location';
	}
}

function startGpsWatch() {
	if (!navigator.geolocation) {
		notifyGeolocationError(null);
		return;
	}
	gpsButton.classList.add('active');
	let firstFix = true;
	state.watchId = navigator.geolocation.watchPosition(
		(pos) => {
			const latlng = [pos.coords.latitude, pos.coords.longitude];
			if (!state.gpsMarker) {
				state.gpsMarker = L.marker(latlng, {
					icon: L.divIcon({ className: '', html: '<div class="gps-dot"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }),
				}).addTo(map);
			} else {
				state.gpsMarker.setLatLng(latlng);
			}
			if (firstFix) {
				map.setView(latlng, Math.max(map.getZoom(), 15));
				firstFix = false;
			}
		},
		(err) => {
			stopGpsWatch();
			// 使い方へ移動して戻ったときに現在地表示が自動で再開し、同じエラーを繰り返さないよう保存し直す
			saveUiState();
			notifyGeolocationError(err);
		},
		{ enableHighAccuracy: true },
	);
}

gpsButton.addEventListener('click', () => {
	if (state.watchId !== null) {
		stopGpsWatch();
	} else {
		startGpsWatch();
	}
	saveUiState();
});

// ---- GPS軌跡記録 ----
// START/STOPで移動軌跡を記録する。位置取得はブラウザタブがフォアグラウンドでないと
// 継続できないため、記録中は画面ロックを防止するWake Lockを併用し、タブが非表示に
// なったら記録を自動停止する（フォアグラウンド前提を許容する運用判断）。
// 現在地表示（#gps-button）と同時にwatchPositionを二重に張らないよう、記録開始時は
// 現在地表示を止め、記録用watchPositionのコールバックでgpsMarkerも更新する。

const TRACK_FLUSH_INTERVAL_MS = 20000;
const TRACK_MAX_POINTS_PER_REQUEST = 200;

// 座標点の間引き。watchPosition（高精度）は止まっていてもほぼ毎秒座標を返し、全部保存すると
// 1点ごとにD1の書き込みが約3行（本体・インデックス・AUTOINCREMENT採番）発生して、アカウント共通の
// 無料枠（1日10万行）を軌跡だけで使い切った（2026-12-09、旭区）。そのため、前に保存した点から
// TRACK_MIN_DISTANCE_M 以上動いたときだけ保存し、止まっていても TRACK_MAX_INTERVAL_MS ごとに1点は
// 保存する（記録の継続時間が分かるように）。誤差が TRACK_MAX_ACCURACY_M を超える点は保存しない。
const TRACK_MIN_DISTANCE_M = 10;
const TRACK_MAX_INTERVAL_MS = 30000;
const TRACK_MAX_ACCURACY_M = 50;

function trackDistanceMeters(a, b) {
	const R = 6371000;
	const toRad = (d) => (d * Math.PI) / 180;
	const dLat = toRad(b.lat - a.lat);
	const dLng = toRad(b.lng - a.lng);
	const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
	return 2 * R * Math.asin(Math.sqrt(h));
}

// 間引き条件を満たす点なら保存バッファと地図の線に追加する。
function keepTrackPoint(point) {
	const last = state.trackLastKept;
	if (last) {
		const elapsed = new Date(point.recorded_at) - new Date(last.recorded_at);
		if (trackDistanceMeters(last, point) < TRACK_MIN_DISTANCE_M && elapsed < TRACK_MAX_INTERVAL_MS) return;
	}
	state.trackLastKept = point;
	state.trackBuffer.push(point);
	state.trackPolyline.addLatLng([point.lat, point.lng]);
}

async function flushTrackBuffer() {
	if (state.trackId === null || state.trackBuffer.length === 0) return;
	const trackId = state.trackId;
	const toSend = state.trackBuffer.splice(0, TRACK_MAX_POINTS_PER_REQUEST);
	try {
		const res = await apiFetch(`/api/gps-tracks/${trackId}/points`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ points: toSend }),
		});
		if (!res.ok) {
			state.trackBuffer = toSend.concat(state.trackBuffer);
			const data = await res.json().catch(() => ({}));
			notifyTrackSaveError(data.error ?? '軌跡の保存に失敗しました');
		} else {
			trackSaveErrorShown = null;
		}
	} catch {
		state.trackBuffer = toSend.concat(state.trackBuffer);
	}
}

// 軌跡の送信は記録中に繰り返し行われるため、同じエラーを何度も表示しないよう、
// 送信が成功するまでは同じ文言のエラーは1回だけ表示する（送信できなかった点は手元に残して再送する）。
let trackSaveErrorShown = null;
function notifyTrackSaveError(message) {
	if (trackSaveErrorShown === message) return;
	trackSaveErrorShown = message;
	alert(`軌跡を保存できませんでした。記録は続けますが、保存できるまで再送を試みます。\n\n${message}`);
}

const trackRecordButton = document.getElementById('track-record-button');

async function startTracking() {
	stopGpsWatch();
	if (!navigator.geolocation) {
		notifyGeolocationError(null);
		return;
	}

	const res = await apiFetch('/api/gps-tracks/start', { method: 'POST' });
	const data = await res.json();
	if (!res.ok) {
		alert(data.error ?? '記録の開始に失敗しました');
		return;
	}

	state.trackId = data.track_id;
	state.trackBuffer = [];
	state.trackLastKept = null;
	state.trackLatest = null;
	state.trackPolyline = L.polyline([], { color: TRACK_COLOR_TODAY, weight: 4 }).addTo(map);
	trackRecordButton.classList.add('active');
	gpsButton.disabled = true;

	if (navigator.wakeLock) {
		state.wakeLock = await navigator.wakeLock.request('screen').catch(() => null);
	}

	let firstFix = true;
	state.trackWatchId = navigator.geolocation.watchPosition(
		(pos) => {
			const latlng = [pos.coords.latitude, pos.coords.longitude];
			const point = {
				lat: pos.coords.latitude,
				lng: pos.coords.longitude,
				recorded_at: new Date(pos.timestamp).toISOString(),
				accuracy: pos.coords.accuracy,
			};
			if (point.accuracy <= TRACK_MAX_ACCURACY_M) {
				// 終了時に最後の位置を保存するため、精度条件を満たした最新の点は間引きに関係なく覚えておく
				state.trackLatest = point;
				keepTrackPoint(point);
			}
			if (!state.gpsMarker) {
				state.gpsMarker = L.marker(latlng, {
					icon: L.divIcon({ className: '', html: '<div class="gps-dot"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }),
				}).addTo(map);
			} else {
				state.gpsMarker.setLatLng(latlng);
			}
			if (firstFix) {
				map.setView(latlng, Math.max(map.getZoom(), 15));
				firstFix = false;
			}
		},
		async (err) => {
			// 未送信の点を失わないよう、記録の終了（送信）を待ってから使い方へ誘導する
			await stopTracking();
			notifyGeolocationError(err);
		},
		{ enableHighAccuracy: true },
	);

	state.trackFlushTimer = setInterval(flushTrackBuffer, TRACK_FLUSH_INTERVAL_MS);
}

async function stopTracking() {
	if (state.trackId === null) return;
	const trackId = state.trackId;

	if (state.trackWatchId !== null) {
		navigator.geolocation.clearWatch(state.trackWatchId);
		state.trackWatchId = null;
	}
	if (state.trackFlushTimer !== null) {
		clearInterval(state.trackFlushTimer);
		state.trackFlushTimer = null;
	}
	// 間引きで捨てた最後の位置を保存し、軌跡の終点と終了時刻を実際に近づける
	if (state.trackLatest && state.trackLatest !== state.trackLastKept) {
		state.trackBuffer.push(state.trackLatest);
	}
	state.trackLastKept = null;
	state.trackLatest = null;
	// オフライン等で送信不能な場合の無限ループを避けるため試行回数に上限を設ける
	for (let attempts = 0; state.trackBuffer.length > 0 && attempts < 5; attempts++) {
		await flushTrackBuffer();
	}
	if (state.trackBuffer.length > 0) {
		alert(`保存できなかった軌跡の点が${state.trackBuffer.length}件あります。この分の軌跡は記録されません。`);
	}
	const stopRes = await apiFetch(`/api/gps-tracks/${trackId}/stop`, { method: 'POST' }).catch(() => null);
	if (stopRes && !stopRes.ok) {
		const data = await stopRes.json().catch(() => ({}));
		alert(`軌跡記録の終了を保存できませんでした。\n\n${data.error ?? ''}`);
	}
	state.trackId = null;

	if (state.wakeLock) {
		await state.wakeLock.release().catch(() => {});
		state.wakeLock = null;
	}
	if (state.gpsMarker) {
		map.removeLayer(state.gpsMarker);
		state.gpsMarker = null;
	}
	if (state.trackPolyline) {
		map.removeLayer(state.trackPolyline);
		liveTrackLayerGroup.addLayer(state.trackPolyline);
		if (!map.hasLayer(liveTrackLayerGroup)) liveTrackLayerGroup.addTo(map);
		state.trackPolyline = null;
	}
	trackRecordButton.classList.remove('active');
	gpsButton.disabled = false;
}

trackRecordButton.addEventListener('click', () => {
	if (state.trackId !== null) {
		stopTracking();
	} else {
		startTracking();
	}
});

document.addEventListener('visibilitychange', () => {
	if (document.visibilityState === 'hidden' && state.trackId !== null) {
		stopTracking();
	}
	// 画面を離れるとき（他のアプリへ切り替え・タブを閉じる）は、保存待ちの区画データをすぐ保存する
	if (document.visibilityState === 'hidden' && termCacheSaveTimer !== null) {
		saveTermCacheNow();
	}
	// 画面に戻ったとき（他のアプリから切り替えた・スリープから復帰した）は、他の人の更新を反映する。
	// ポップアップを開いている間は、入力中の内容を消さないよう同期しない（開き直したときに反映される）。
	if (document.visibilityState === 'visible' && !document.querySelector('.leaflet-popup')) {
		syncChanges().catch(() => {});
	}
});

// ---- メニュー ----

const menuButton = document.getElementById('menu-button');
const menuPanel = document.getElementById('menu-panel');
menuButton.addEventListener('click', () => menuPanel.classList.toggle('show'));
document.addEventListener('click', (e) => {
	if (!menuPanel.contains(e.target) && e.target !== menuButton) menuPanel.classList.remove('show');
});

// メニューの「バージョン情報」に現在のバージョン番号を添える（public/versions.json の先頭が最新）。
// 取得できなくても項目名が番号なしになるだけなので、エラーは表示しない
fetch('/versions.json', { cache: 'no-cache' })
	.then((res) => res.json())
	.then((versions) => {
		if (versions[0]?.version) {
			document.getElementById('version-link').textContent = `バージョン情報（${versions[0].version}）`;
		}
	})
	.catch(() => {});

document.getElementById('logout-button').addEventListener('click', () => {
	localStorage.removeItem(SESSION_KEY);
	sessionStorage.removeItem(UI_STATE_KEY); // 次にログインする人へ表示状態を引き継がない
	location.href = '/login.html';
});

// ---- ヘッダの開閉 ----
// 三角マーク（.header-toggle-hint）のクリックのみで開閉する。Leafletは自分では
// コンテナサイズの変化を検知しないため、開閉後は必ずinvalidateSize()でタイル表示を再計算させる。

const header = document.getElementById('header');
document.querySelector('.header-toggle-hint').addEventListener('click', () => {
	header.classList.toggle('collapsed');
	requestAnimationFrame(() => map.invalidateSize());
});

// ---- 検索 ----
// ヘッダの🔍ボタンで検索欄を開閉する。入力中はシステム内データ（町丁目・投票所・コメント）を
// 通信なしで即時に絞り込み、Enter／検索ボタン押下時のみ外部API（国土地理院 住所検索・
// OpenStreetMap Nominatim）にも問い合わせる（Nominatimの利用規約で入力中の逐次問い合わせが
// 禁止されているため）。外部APIはどちらもAPIキー不要・CORS許可済みでブラウザから直接呼ぶ。

const GSI_ADDRESS_SEARCH_URL = 'https://msearch.gsi.go.jp/address-search/AddressSearch';
const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
const SEARCH_FOCUS_ZOOM = 17;
const SEARCH_LOCAL_RESULT_LIMIT = 20;

const searchButton = document.getElementById('search-button');
const searchForm = document.getElementById('search-form');
const searchInput = document.getElementById('search-input');
const searchResultsPanel = document.getElementById('search-results');
const searchResultLayer = L.layerGroup().addTo(map); // 検索でフォーカスした地点の一時的な強調表示
let searchSeq = 0; // 古い外部検索の応答で新しい結果を上書きしないための通し番号
let chomeSearchIndex = null;

const KANJI_DIGITS = { 〇: '0', 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' };

/** 部分一致比較用の正規化。全角英数→半角、ヶ/ケの統一、漢数字→算用数字（「二丁目」と「2丁目」を
 *  一致させるため。「二俣川」→「2俣川」のように地名側も変換されるが、比較の両辺に同じ変換を
 *  かけるので一致判定には影響しない）、空白除去。 */
function normalizeQuery(str) {
	return String(str ?? '')
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[ヶヵ]/g, 'ケ')
		.replace(/[〇一二三四五六七八九]/g, (ch) => KANJI_DIGITS[ch])
		.replace(/\s+/g, '');
}

/** 町丁目名→範囲の索引。エリア境界レイヤーがある地域はその各ポリゴン、無い地域は区画の
 *  town/chomeごとに範囲を合成する。初回検索時に一度だけ作る。 */
function buildChomeSearchIndex() {
	const index = new Map();
	const source = chomeLayer ?? geoLayer;
	if (!source) return [];
	source.eachLayer((layer) => {
		const { town, chome } = layer.feature.properties;
		if (!town) return;
		const label = chome ? `${town}${chome}丁目` : town;
		const entry = index.get(label);
		if (entry) {
			entry.bounds.extend(layer.getBounds());
			entry.features.push(layer.feature);
		} else {
			// getBounds()はレイヤー内部の範囲オブジェクトそのものを返すため、extendで書き換えないよう複製する
			const b = layer.getBounds();
			index.set(label, { label, key: normalizeQuery(label), bounds: L.latLngBounds(b.getSouthWest(), b.getNorthEast()), features: [layer.feature] });
		}
	});
	return Array.from(index.values());
}

function searchLocal(query) {
	const q = normalizeQuery(query);
	if (!q) return [];
	chomeSearchIndex ??= buildChomeSearchIndex();
	const results = [];
	for (const entry of chomeSearchIndex) {
		if (entry.key.includes(q)) {
			results.push({ kind: '町丁目', title: entry.label, focus: () => focusChome(entry) });
		}
	}
	for (const s of state.pollingStations) {
		if (normalizeQuery(s.name).includes(q) || normalizeQuery(s.address).includes(q)) {
			results.push({ kind: '投票所', title: s.name, sub: s.address, focus: () => focusPollingStation(s) });
		}
	}
	for (const c of state.comments.values()) {
		if (c.body && normalizeQuery(c.body).includes(q)) {
			results.push({ kind: 'コメント', title: c.body.split('\n')[0], sub: commentCategoryMeta(c.category).label, focus: () => focusComment(c) });
		}
	}
	return results.slice(0, SEARCH_LOCAL_RESULT_LIMIT);
}

/** 外部検索の対象範囲＝この地域の区画全体（少し余白を持たせる）。地域ごとの設定は不要。 */
function searchBounds() {
	return (geoLayer ? geoLayer.getBounds() : map.getBounds()).pad(0.1);
}

async function searchGsi(query) {
	const bounds = searchBounds();
	const fetchOnce = async (q) => {
		const res = await fetch(`${GSI_ADDRESS_SEARCH_URL}?q=${encodeURIComponent(q)}`);
		if (!res.ok) throw new Error(`GSI ${res.status}`);
		const features = await res.json();
		return features
			.map((f) => ({ lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0], title: f.properties.title }))
			// 部分一致しなかった場合に返る「神奈川県横浜市旭区」のような地域全体を指す結果は除外する
			.filter((r) => bounds.contains([r.lat, r.lng]) && !REGION_CITY_NAMES.some((name) => r.title.endsWith(name)));
	};
	// 地理院APIは「旭区役所」→「大阪市旭区」のように他地域も返すため範囲で絞り込む。市区名を省いた
	// 住所（「鶴ケ峰1-4-12」等）は範囲内の結果が出ないことがあるので、市区町村名を前置して1回だけ再試行する
	// （複数の市区町村を含む地域では、それぞれの名前で検索して結果を合わせる）。
	let results = await fetchOnce(query);
	if (results.length === 0 && !REGION_CITY_NAMES.some((name) => query.includes(name))) {
		results = (await Promise.all(REGION_CITY_NAMES.map((name) => fetchOnce(`${name}${query}`)))).flat();
		if (REGION_CITY_NAMES.length > 1) {
			// その町が無い方の名前を付けると「横浜市旭区中山1-1-1」→「中希望が丘」のように1文字だけ合う町が返るので、
			// 町名の先頭2文字が合う結果があればそれだけにする
			const head = normalizeQuery(query).slice(0, 2);
			const matched = results.filter((r) => REGION_CITY_NAMES.some((name) => normalizeQuery(r.title.split(name)[1]).startsWith(head)));
			if (matched.length > 0) results = matched;
		}
	}
	return results.map((r) => ({
		kind: '住所',
		title: r.title.replace(/^神奈川県/, ''),
		focus: () => focusPoint([r.lat, r.lng], r.title),
	}));
}

async function searchNominatim(query) {
	const b = searchBounds();
	const params = new URLSearchParams({
		q: query,
		format: 'jsonv2',
		countrycodes: 'jp',
		'accept-language': 'ja',
		limit: '8',
		bounded: '1',
		viewbox: [b.getWest(), b.getNorth(), b.getEast(), b.getSouth()].join(','),
	});
	const res = await fetch(`${NOMINATIM_SEARCH_URL}?${params}`);
	if (!res.ok) throw new Error(`Nominatim ${res.status}`);
	const places = await res.json();
	return places.map((p) => {
		// display_nameは「施設名, 道路, 町丁目, …, 横浜市, 神奈川県, 郵便番号, 日本」の順なので、
		// 国・県・郵便番号を除いて逆順に並べ、「横浜市 旭区 鶴ケ峰 …」の住所風の補足にする。
		const parts = p.display_name.split(', ').filter((part) => !['日本', '神奈川県'].includes(part) && !/^\d{3}-\d{4}$/.test(part));
		const title = p.name || parts[0];
		const sub = parts.slice(1).reverse().join(' ');
		return { kind: '施設', title, sub, focus: () => focusPoint([Number(p.lat), Number(p.lon)], title) };
	});
}

function renderSearchResults(results, { message = '', showAttribution = false } = {}) {
	searchResultsPanel.innerHTML = '';
	for (const r of results) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'search-result';
		button.innerHTML = `<span class="search-kind">${escapeHtml(r.kind)}</span><span>${escapeHtml(r.title)}${r.sub ? `<span class="search-sub">${escapeHtml(r.sub)}</span>` : ''}</span>`;
		button.addEventListener('click', () => {
			hideSearchResults();
			searchInput.blur(); // スマホでソフトキーボードを閉じ、地図を見えるようにする
			r.focus();
		});
		searchResultsPanel.appendChild(button);
	}
	if (message) {
		const p = document.createElement('div');
		p.className = 'search-message';
		p.textContent = message;
		searchResultsPanel.appendChild(p);
	}
	if (showAttribution) {
		const p = document.createElement('div');
		p.className = 'search-attribution';
		p.textContent = '住所検索: 国土地理院 / 施設検索: © OpenStreetMap contributors';
		searchResultsPanel.appendChild(p);
	}
	searchResultsPanel.classList.toggle('show', searchResultsPanel.childElementCount > 0);
}

function hideSearchResults() {
	searchResultsPanel.classList.remove('show');
}

function focusPoint(latlng, title) {
	searchResultLayer.clearLayers();
	const marker = L.circleMarker(latlng, { radius: 10, color: '#dc2626', weight: 3, fillColor: '#dc2626', fillOpacity: 0.3 });
	marker.bindPopup(escapeHtml(title));
	searchResultLayer.addLayer(marker);
	map.setView(latlng, Math.max(map.getZoom(), SEARCH_FOCUS_ZOOM));
	marker.openPopup();
}

function focusChome(entry) {
	searchResultLayer.clearLayers();
	searchResultLayer.addLayer(
		L.geoJSON(entry.features, { interactive: false, style: { color: '#dc2626', weight: 4, dashArray: '8 6', fill: false } }),
	);
	map.fitBounds(entry.bounds);
}

function focusPollingStation(station) {
	searchResultLayer.clearLayers();
	// 投票所が非表示なら表示に切り替える（ヘッダのチェックボックスと状態を揃える）
	const toggle = document.getElementById('polling-station-toggle');
	if (!toggle.checked) {
		toggle.checked = true;
		pollingStationLayer.addTo(map);
		saveUiState();
	}
	const marker = pollingStationLayer.getLayers().find((m) => m.pollingStation === station);
	map.setView([station.lat, station.lng], Math.max(map.getZoom(), SEARCH_FOCUS_ZOOM));
	marker?.openPopup();
}

function focusComment(comment) {
	const marker = map.hasLayer(commentLayerGroup) ? commentLayerGroup.getLayers().find((m) => m.commentId === comment.comment_id) : null;
	if (!marker) {
		// フィルタで非表示のカテゴリは位置の強調表示のみ
		focusPoint([comment.lat, comment.lng], comment.body);
		return;
	}
	searchResultLayer.clearLayers();
	map.setView([comment.lat, comment.lng], Math.max(map.getZoom(), SEARCH_FOCUS_ZOOM));
	marker.openPopup();
}

searchButton.addEventListener('click', () => {
	const open = header.classList.toggle('search-open');
	if (open) {
		header.classList.remove('collapsed'); // 折りたたみ中は検索欄も隠れるため開く
		searchInput.focus();
	} else {
		hideSearchResults();
		searchResultLayer.clearLayers();
	}
	searchButton.classList.toggle('active', open);
	requestAnimationFrame(() => map.invalidateSize());
});

searchInput.addEventListener('input', () => {
	searchSeq++;
	const query = searchInput.value.trim();
	if (!query) {
		hideSearchResults();
		return;
	}
	const local = searchLocal(query);
	renderSearchResults(local, { message: local.length === 0 ? 'Enterで住所・施設を検索' : '' });
});

searchInput.addEventListener('focus', () => {
	if (searchInput.value.trim() && searchResultsPanel.childElementCount > 0) searchResultsPanel.classList.add('show');
});

searchForm.addEventListener('submit', async (e) => {
	e.preventDefault();
	const query = searchInput.value.trim();
	if (!query) return;
	const seq = ++searchSeq;
	const local = searchLocal(query);
	renderSearchResults(local, { message: '住所・施設を検索中…' });
	const [gsi, nominatim] = await Promise.allSettled([searchGsi(query), searchNominatim(query)]);
	if (seq !== searchSeq) return;
	const external = [...(gsi.status === 'fulfilled' ? gsi.value : []), ...(nominatim.status === 'fulfilled' ? nominatim.value : [])];
	const failed = gsi.status === 'rejected' || nominatim.status === 'rejected';
	const results = [...local, ...external];
	let message = '';
	if (results.length === 0) message = failed ? '見つかりませんでした（外部検索の一部が失敗しました）' : '見つかりませんでした';
	else if (failed) message = '外部検索の一部が失敗しました';
	renderSearchResults(results, { message, showAttribution: true });
});

document.addEventListener('click', (e) => {
	if (!searchResultsPanel.contains(e.target) && !searchForm.contains(e.target)) hideSearchResults();
});

const newTermButton = document.getElementById('new-term-button');
if (session.user.role === '管理者') {
	newTermButton.style.display = 'block';
	document.getElementById('assignee-summary-link').style.display = 'block';
	document.getElementById('users-link').style.display = 'block';
	document.getElementById('polling-stations-link').style.display = 'block';
	document.getElementById('data-clear-link').style.display = 'block';
	newTermButton.addEventListener('click', () => {
		menuPanel.classList.remove('show');
		openNewTermModal();
	});
}

// ---- 新ターム開始モーダル ----

const newTermModal = document.getElementById('new-term-modal');
const newTermNameInput = document.getElementById('new-term-name-input');
const newTermInheritList = document.getElementById('new-term-inherit-list');
const newTermError = document.getElementById('new-term-error');

function openNewTermModal() {
	newTermNameInput.value = '';
	newTermError.textContent = '';

	newTermInheritList.innerHTML = '';
	const noneOption = document.createElement('label');
	noneOption.className = 'inherit-option';
	noneOption.innerHTML = '<input type="radio" name="inherit-term" value="" checked> 継承しない';
	newTermInheritList.appendChild(noneOption);

	for (const term of state.terms) {
		const option = document.createElement('label');
		option.className = 'inherit-option';
		const label = `${term.term_name}${term.status === '進行中' ? '' : '（完了）'}`;
		option.innerHTML = `<input type="radio" name="inherit-term" value="${term.term_id}"> ${label}`;
		newTermInheritList.appendChild(option);
	}

	newTermModal.classList.add('show');
	newTermNameInput.focus();
}

function closeNewTermModal() {
	newTermModal.classList.remove('show');
}

document.getElementById('new-term-cancel').addEventListener('click', closeNewTermModal);

document.getElementById('new-term-submit').addEventListener('click', async () => {
	const termName = newTermNameInput.value.trim();
	if (!termName) {
		newTermError.textContent = 'タームの名称を入力してください';
		return;
	}
	const selected = newTermInheritList.querySelector('input[name="inherit-term"]:checked');
	const inheritFromTermId = selected && selected.value ? Number(selected.value) : null;

	const res = await apiFetch('/api/term/new', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ term_name: termName, inherit_from_term_id: inheritFromTermId }),
	});
	const data = await res.json();
	if (!res.ok) {
		newTermError.textContent = data.error ?? '新タームの開始に失敗しました';
		return;
	}
	closeNewTermModal();
	await loadTerms();
});

// ---- 軌跡照会 ----
// 記録済みのGPS軌跡（gps_tracks/gps_track_points）を日付範囲で照会し、地図に重ね描きする。
// 一般ユーザーは自分の軌跡のみ、管理者は全員分または特定ユーザーを選んで閲覧できる
// （権限の判定はサーバー側 GET /api/gps-tracks 内で行っており、フロントのユーザー選択欄は
// 管理者にのみ表示する）。

// 全ユーザー共通で、当日／前日以前の2色のみで色分けする（ユーザーごとの色分けはしない）。
// 当日色は記録中のリアルタイム描画（startTracking）でも同じ色を使う。
const TRACK_COLOR_TODAY = '#22c55e';
const TRACK_COLOR_PAST = '#fb923c';

// UTCのISO日時からJST（この機能の利用地域、夏時間なし固定+9:00）のカレンダー日文字列を得る。
function jstDateString(date) {
	return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function colorForTrack(startedAt) {
	return jstDateString(new Date(startedAt)) === jstDateString(new Date()) ? TRACK_COLOR_TODAY : TRACK_COLOR_PAST;
}

const trackQueryModal = document.getElementById('track-query-modal');
const trackQueryFromInput = document.getElementById('track-query-from');
const trackQueryToInput = document.getElementById('track-query-to');
const trackQueryUserField = document.getElementById('track-query-user-field');
const trackQueryUserSelect = document.getElementById('track-query-user-select');
const trackQueryDuration = document.getElementById('track-query-duration');
const trackQueryError = document.getElementById('track-query-error');

// 対象ユーザーselectの選択肢を構築する。モーダルを開くときと、保存済み状態からの
// 軌跡表示復元（init()）の両方から呼ぶ。
function populateTrackQueryUserSelect() {
	if (session.user.role === '管理者') {
		trackQueryUserField.style.display = 'block';
		trackQueryUserSelect.innerHTML =
			'<option value="">(全員)</option>' + state.activeUsers.map((u) => `<option value="${u.user_id}">${escapeHtml(u.name)}</option>`).join('');
	} else {
		trackQueryUserField.style.display = 'none';
	}
}

function openTrackQueryModal() {
	trackQueryError.textContent = '';
	if (!trackQueryFromInput.value) {
		const today = new Date().toISOString().slice(0, 10);
		trackQueryFromInput.value = currentTerm()?.start_date ?? today;
		trackQueryToInput.value = today;
	}
	populateTrackQueryUserSelect();
	trackQueryModal.classList.add('show');
	updateTrackDuration();
}

function closeTrackQueryModal() {
	trackQueryModal.classList.remove('show');
}

// from/toとuser選択に応じてtrack一覧を取得する共通処理。「表示」ボタンでの地図描画と、
// 日付/ユーザー変更のたびの累積時間再計算の両方から呼ばれる。summary:trueのときは座標点を
// 含まない軽量レスポンスを要求する（累積時間の計算にのみ使う場合、期間全体の座標点を
// 毎回まるごと取得すると参加人数・記録期間次第でレスポンスが巨大になるため）。
async function fetchTracksForRange({ summary = false } = {}) {
	const from = trackQueryFromInput.value;
	const to = trackQueryToInput.value;
	if (!from || !to) return null;

	const params = new URLSearchParams({ from, to });
	if (session.user.role === '管理者' && trackQueryUserSelect.value) {
		params.set('user_id', trackQueryUserSelect.value);
	}
	if (summary) params.set('summary', '1');
	const res = await apiFetch(`/api/gps-tracks?${params.toString()}`);
	const data = await res.json();
	if (!res.ok) {
		return { error: data.error ?? '照会に失敗しました' };
	}
	return { tracks: data.tracks };
}

function formatDuration(totalSeconds) {
	const totalMinutes = Math.round(totalSeconds / 60);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours === 0) return `${minutes}分`;
	return `${hours}時間${minutes}分`;
}

function formatDistance(totalMeters) {
	if (totalMeters < 1000) return `${Math.round(totalMeters)}m`;
	return `${(totalMeters / 1000).toFixed(1)}km`;
}

async function updateTrackDuration() {
	const result = await fetchTracksForRange({ summary: true });
	if (!result || result.error) {
		trackQueryDuration.textContent = '';
		return;
	}
	const totalSeconds = result.tracks.reduce((sum, t) => sum + (t.duration_seconds ?? 0), 0);
	const totalMeters = result.tracks.reduce((sum, t) => sum + (t.distance_meters ?? 0), 0);
	trackQueryDuration.textContent = `記録累計時間: ${formatDuration(totalSeconds)} / 移動距離: ${formatDistance(totalMeters)}`;
}

trackQueryFromInput.addEventListener('change', updateTrackDuration);
trackQueryToInput.addEventListener('change', updateTrackDuration);
trackQueryUserSelect.addEventListener('change', updateTrackDuration);

document.getElementById('track-query-button').addEventListener('click', () => {
	menuPanel.classList.remove('show');
	openTrackQueryModal();
});
document.getElementById('track-query-close').addEventListener('click', closeTrackQueryModal);

// 軌跡照会の結果をtrackQueryLayerGroupへ描画する。「表示」ボタン押下時と、メニュー内リンクへの
// 遷移から地図に戻った際の復元（init()）の両方から呼ばれる。
function renderTrackResults(tracks) {
	trackQueryLayerGroup.clearLayers();
	for (const track of tracks) {
		if (track.points.length === 0) continue;
		const latlngs = track.points.map((p) => [p.lat, p.lng]);
		const polyline = L.polyline(latlngs, { color: colorForTrack(track.started_at), weight: 4 });
		const popup = document.createElement('div');
		popup.className = 'popup-content';
		popup.innerHTML = `
			<div class="title">${escapeHtml(track.user_name)}</div>
			<div class="row"><span>開始:</span><span>${new Date(track.started_at).toLocaleString('ja-JP')}</span></div>
			<div class="row"><span>終了:</span><span>${track.ended_at ? new Date(track.ended_at).toLocaleString('ja-JP') : '記録中'}</span></div>
		`;
		polyline.bindPopup(popup);
		trackQueryLayerGroup.addLayer(polyline);
	}
	if (!map.hasLayer(trackQueryLayerGroup)) trackQueryLayerGroup.addTo(map);
}

document.getElementById('track-query-clear').addEventListener('click', () => {
	trackQueryLayerGroup.clearLayers();
	if (map.hasLayer(trackQueryLayerGroup)) map.removeLayer(trackQueryLayerGroup);
	liveTrackLayerGroup.clearLayers();
	if (map.hasLayer(liveTrackLayerGroup)) map.removeLayer(liveTrackLayerGroup);
	saveUiState();
	closeTrackQueryModal();
});

document.getElementById('track-query-show').addEventListener('click', async () => {
	if (!trackQueryFromInput.value || !trackQueryToInput.value) {
		trackQueryError.textContent = '開始日・終了日を指定してください';
		return;
	}
	trackQueryError.textContent = '';

	const result = await fetchTracksForRange();
	if (result.error) {
		trackQueryError.textContent = result.error;
		return;
	}

	renderTrackResults(result.tracks);
	saveUiState();
	closeTrackQueryModal();
});

// ---- 初期化 ----

async function init() {
	const usersRes = await fetch('/api/users/active');
	state.activeUsers = await usersRes.json();
	populateAssigneeFilterSelect();
	populateCommentFilterCheckboxes();
	restoreTrackQueryDisplay();
	await loadBoundary();
	if (typeof CHOME_BOUNDARY_GEOJSON_PATH !== 'undefined') {
		await loadChomeBoundary();
	}
	await loadPollingStations();
	if (document.getElementById('polling-station-toggle').checked) pollingStationLayer.addTo(map);

	await loadComments();
	await loadTerms();

	if (savedUiState?.gpsActive) {
		startGpsWatch();
	}
}

// 軌跡照会で「表示」した状態は、バーガーメニュー内リンクへの遷移から地図に戻った際にも
// 維持する（フルページ遷移でJS状態は失われるため、保存済みパラメータで取得し直す）。
// init()の他の逐次処理を待たせないよう、独立して（awaitせず）呼び出す。
async function restoreTrackQueryDisplay() {
	if (!savedUiState?.trackQueryVisible) return;
	trackQueryFromInput.value = savedUiState.trackQueryFrom ?? '';
	trackQueryToInput.value = savedUiState.trackQueryTo ?? '';
	populateTrackQueryUserSelect();
	trackQueryUserSelect.value = savedUiState.trackQueryUserId ?? '';
	const result = await fetchTracksForRange();
	if (result && !result.error) {
		renderTrackResults(result.tracks);
	}
}

init();
