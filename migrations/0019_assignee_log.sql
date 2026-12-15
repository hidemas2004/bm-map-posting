-- 区画担当の変更履歴（区画のポップアップの「履歴」。worker/records.ts・worker/activity_log.ts）。
--   区画担当が実際に変わったときだけ、区画ごとに1行追加する。実績の増減は従来どおり activity_log に記録する。
--   via: 変更のきっかけ。'assignee'=区画担当の設定 | 'record'=実績の記録時に「変更して記録」 |
--        'area_manager'=エリア担当の設定による一括の置き換え
--   担当者名は変更時点の名前を複製して持つ（'' は未担当）。日時はUTCのISO 8601（他のテーブルと同じ）。
--   新ターム開始時の担当の引き継ぎは記録しない（全区画ぶんの書き込みになるため）。
-- これより前の担当変更は記録が無いので、履歴には出ない。
-- 外部キーは付けない（areas の行を消すとき、外部キーの確認で全行が読まれるのを避けるため。READMEの緑区の取り消し参照）。
-- ターム削除時は worker/reset.ts が明示的に消す。
--
-- 適用順の注意: このテーブルを読み書きするコードをデプロイする前に、必ず本マイグレーションを適用すること。
CREATE TABLE assignee_log (
  log_id            INTEGER PRIMARY KEY AUTOINCREMENT,
  term_id           INTEGER NOT NULL,
  area_id           TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  user_id           TEXT NOT NULL,   -- 変更した人
  user_name         TEXT NOT NULL,
  old_assignee_name TEXT NOT NULL DEFAULT '',
  new_assignee_name TEXT NOT NULL DEFAULT '',
  via               TEXT NOT NULL CHECK (via IN ('assignee', 'record', 'area_manager'))
);
CREATE INDEX idx_assignee_log_term_area ON assignee_log (term_id, area_id);
