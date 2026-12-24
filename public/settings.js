// 設定ページ（端末ごと）。保存の形式と初期設定は settings-store.js。
requireSession();

const savedSettings = loadSettings();
let settings = savedSettings; // 画面で選んでいる内容。「確定」を押すまで保存しない

function update(changes) {
	settings = { ...settings, ...changes };
}

/**
 * 地図は、同じタブで開いていた間の表示状態を初期状態より優先して復元する（app.js）。
 * 変えた項目をその表示状態から消し、地図に戻ったときに新しい設定が反映されるようにする。
 */
function forgetChangedUiState() {
	const changed = (key) => JSON.stringify(settings[key]) !== JSON.stringify(savedSettings[key]);
	try {
		const uiState = JSON.parse(sessionStorage.getItem(UI_STATE_KEY));
		if (!uiState) return;
		if (changed('initialFilter')) delete uiState.assigneeFilter;
		if (changed('pollingStationVisible')) delete uiState.pollingStationVisible;
		if (changed('hiddenCommentCategories')) delete uiState.commentFilterCategories;
		sessionStorage.setItem(UI_STATE_KEY, JSON.stringify(uiState));
	} catch {
		// 消せなくても、次に地図を開き直したときには反映される
	}
}

function addOption(containerId, { type, name, label, checked, disabled = false, sampleColor, onChange }) {
	const labelEl = document.createElement('label');
	if (disabled) labelEl.classList.add('disabled');
	const input = document.createElement('input');
	input.type = type;
	if (name) input.name = name;
	input.checked = checked;
	input.disabled = disabled;
	input.addEventListener('change', () => onChange(input.checked));
	labelEl.appendChild(input);
	if (sampleColor) {
		const sample = document.createElement('span');
		sample.className = 'color-sample';
		// 地図と同じ濃淡（最も薄い〜最も濃い）で見せる
		const alpha = (opacity) => Math.round(opacity * 255).toString(16).padStart(2, '0');
		sample.style.background = `linear-gradient(90deg, ${sampleColor}${alpha(MIN_FILL_OPACITY)}, ${sampleColor}${alpha(MAX_FILL_OPACITY)})`;
		labelEl.appendChild(sample);
	}
	labelEl.append(label);
	document.getElementById(containerId).appendChild(labelEl);
}

function render() {
	for (const id of ['color-options', 'filter-options', 'checkbox-options', 'area-gesture-options', 'pin-gesture-options']) document.getElementById(id).innerHTML = '';

	for (const c of ASSIGNED_FILL_COLORS) {
		addOption('color-options', {
			type: 'radio',
			name: 'fill-color',
			label: c.label,
			sampleColor: c.color,
			checked: settings.fillColor === c.value,
			onChange: () => update({ fillColor: c.value }),
		});
	}
	for (const f of INITIAL_FILTERS) {
		addOption('filter-options', {
			type: 'radio',
			name: 'initial-filter',
			label: f.label,
			checked: settings.initialFilter === f.value,
			onChange: () => update({ initialFilter: f.value }),
		});
	}
	addOption('checkbox-options', {
		type: 'checkbox',
		label: '投票所',
		checked: settings.pollingStationVisible,
		onChange: (checked) => update({ pollingStationVisible: checked }),
	});
	for (const category of COMMENT_CATEGORIES) {
		addOption('checkbox-options', {
			type: 'checkbox',
			label: category.label,
			checked: !settings.hiddenCommentCategories.includes(category.value),
			onChange: (checked) => {
				const others = settings.hiddenCommentCategories.filter((v) => v !== category.value);
				update({ hiddenCommentCategories: checked ? others : [...others, category.value] });
			},
		});
	}
	// 区画情報の表示とピンの追加に同じ操作は割り当てられないので、もう一方で選んでいる操作は選べなくする
	for (const [containerId, key, otherKey] of [
		['area-gesture-options', 'areaInfoGesture', 'pinGesture'],
		['pin-gesture-options', 'pinGesture', 'areaInfoGesture'],
	]) {
		for (const g of MAP_GESTURES) {
			addOption(containerId, {
				type: 'radio',
				name: key,
				label: g.label,
				checked: settings[key] === g.value,
				disabled: settings[otherKey] === g.value,
				onChange: () => {
					update({ [key]: g.value });
					render();
				},
			});
		}
	}
}

document.getElementById('reset-button').addEventListener('click', () => {
	update(defaultSettings());
	render();
});

document.getElementById('cancel-button').addEventListener('click', () => {
	location.href = '/';
});

document.getElementById('confirm-button').addEventListener('click', () => {
	if (!saveSettings(settings)) {
		document.getElementById('settings-error').textContent = 'この端末では設定を保存できません（プライベートブラウズ等）';
		return;
	}
	forgetChangedUiState();
	location.href = '/';
});

render();
