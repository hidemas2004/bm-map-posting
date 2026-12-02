-- 計画参照（public/plans.html・worker/plans.ts）を、PDFの一覧からMarkdownの計画文書に作り替える。
-- 文書は地域ごとに1つで、保存（コミット）するたびに全文を1行追加する（差分は画面側で計算する）。
--   rev_id:          版番号。最大値が最新版。保存時は「画面が開いた時点の版番号＝現在の最新版」の場合だけ
--                    追加する（楽観的排他制御。他の管理者が先に保存していたら409）。
--   summary:         変更内容の要約（保存時に入力。差分から作った案を画面が下書きとして出す）
-- 文書中の画像・添付ファイルの本体は従来どおり地域ごとのR2バケット（binding PLANS）に置く。
--
-- 適用順の注意: このテーブルを読むコードをデプロイする前に、必ず本マイグレーションを適用すること。
CREATE TABLE plan_revisions (
  rev_id          INTEGER PRIMARY KEY AUTOINCREMENT,
  body            TEXT NOT NULL,
  summary         TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  created_by_id   TEXT NOT NULL,
  created_by_name TEXT NOT NULL
);
