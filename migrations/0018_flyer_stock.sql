-- ビラ管理（public/flyers.html・public/warehouses.html・worker/flyers.ts）。倉庫ごとのビラの在庫と入出庫の履歴。
--   flyer_warehouses:   倉庫。追加・修正・削除は管理者のみ。削除は deleted = 1 にするだけで、行と履歴は残す
--                       （一覧・倉庫管理には出さない。誤って消しても戻せ、入出庫の記録も失われない）
--   flyer_transactions: 入出庫の履歴（全員が記録できる）。在庫は列で持たず「入庫の合計 − 出庫の合計」で求める
--                       （在庫の列と履歴が食い違うことがなく、履歴が正本になる）。出庫は在庫を超えられない
--                       （worker/flyers.ts で、在庫の判定と追加を1つのSQL文で行う）
-- 日時はUTCのISO 8601（他のテーブルと同じ。画面で日本時間にする）。更新者の名前は記録時点の名前を複製して持つ。
--
-- 適用順の注意: このテーブルを読むコードをデプロイする前に、必ず本マイグレーションを適用すること。
CREATE TABLE flyer_warehouses (
  warehouse_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  map_url         TEXT NOT NULL DEFAULT '',   -- 住所のGoogle マップのリンク。空なら一覧は「-」
  deleted         INTEGER NOT NULL DEFAULT 0, -- 1=削除済み
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  updated_by_id   TEXT NOT NULL,
  updated_by_name TEXT NOT NULL
);

CREATE TABLE flyer_transactions (
  tx_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  warehouse_id INTEGER NOT NULL REFERENCES flyer_warehouses(warehouse_id),
  kind         TEXT NOT NULL CHECK (kind IN ('in', 'out')),  -- 'in'=入庫 | 'out'=出庫
  quantity     INTEGER NOT NULL CHECK (quantity > 0),
  memo         TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  user_name    TEXT NOT NULL
);
CREATE INDEX idx_flyer_transactions_warehouse ON flyer_transactions (warehouse_id, tx_id);
