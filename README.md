# bm-map-posting

神奈川県内の指定行政区域（基本単位区単位。丁目内の街区相当区画）を対象に、ポスティング活動の予実（配布予定・実績）を
地図上で管理するツール。陣営内部限定。既存の内部ツール `bm-map-streetad`（街宣記録の地図可視化）
とは独立した別プロジェクトだが、同一の設計思想（Cloudflare Workers単一エントリポイント・
ビルドレス・認証の差し替え可能設計）を踏襲している。

## 構成

- Cloudflare Workers（`worker/index.ts`）が静的アセット配信とAPIを兼ねる単一エントリポイント。
  ビルドステップは無し（素のHTML/CSS/JS、Leaflet.jsをCDNから読み込み）。
- データはCloudflare D1（`worker/index.ts` の `DB` バインディング）。世帯数・地域構成などの
  静的情報（`areas`）と、ターム（配布期間）ごとに変動する担当者・実績（`term_data`）を分離して
  正規化している。過去タームの `term_data` 行は新タームを開始しても変更・削除されず、そのまま
  参照できる（`worker/terms.ts` の `createNewTerm`）。
- 認証はユーザーマスタ方式（`users` テーブル）。ログインロジックは `worker/auth.ts` に分離してあり、
  将来の認証方式変更や `bm-map-streetad` との統合時もこのファイルの中身を差し替えるだけでよい。
  セッションはHMAC署名付きの自己完結トークンをフロント側の `localStorage` に保持し、
  `Authorization: Bearer` ヘッダで送信する（サーバー側にセッションストアを持たない。画面側は
  `public/session.js` に共通化）。有効期限は**最終利用から24時間**で、認証付きAPIの呼び出し時に
  期限を延ばしたトークンを `X-Session-Token` ヘッダで返す（`renewSession`。発行から5分以内は省略）。
  再発行の前に `users` を確認し、ログイン不可・氏名や権限の変更があれば401で再ログインさせる。
  合言葉の変更だけではログイン済みの端末は止まらないので、端末の紛失時は `active=0` にする。
- 境界データは地域ごとに `public/data/regions/<地域ID>/boundary.geojson`（大和市は
  `public/data/regions/14213-yamato/boundary.geojson`、約2.0MB・3,094地域）に恒久的に配置され、
  地域を切り替える「差し替え」操作は発生しない（詳細は下記「複数地域の並行運用」）。e-Stat
  （令和2年国勢調査 小地域(基本単位区)境界データ）由来の正式データで、`area_id` はe-Stat標準地域
  コード（KEY_CODE。桁数は区画により異なる）、世帯数も概算ではなく国勢調査の実数。基本単位区は
  丁目よりさらに細かい街区相当の区画（大和市の場合1区画平均約38世帯）で、同一丁目内に複数ある
  場合は区別用に`block`列（本システム独自の表示用連番。詳細は下記「行政区域データの追加・
  基本単位区単位への格上げ手順」参照）を付与している。大和市は基本単位区単位への格上げ前は
  丁目単位（136地域）だったため、どの丁目に属するかが見た目でも分かるよう、旧丁目境界を
  `public/data/regions/14213-yamato/boundary_chome.geojson`として保持し、地図上に表示専用
  （太め・紺色・クリック不可）の補助レイヤーとして重ね描きしている（`worker/config.ts`が
  `env.HAS_CHOME_BOUNDARY`が真の地域でのみ`CHOME_BOUNDARY_*`定数を`/config.js`に出力し、
  `app.js`の`loadChomeBoundary()`が読み込む。この機能は大和市専用データの遺物であり、他地域では
  既定で無効）。
- 「エリア」（エリア担当の設定単位）は`areas.chome_area_id`列（`boundary_chome.geojson`の各境界
  ポリゴンが持つe-Stat KEY_CODEをそのまま転用）で識別する。区画がどの境界ポリゴンに属するかは、
  区画データと`boundary_chome.geojson`の空間結合（点-in-ポリゴン判定、`scripts/lib/geo.mjs`）で
  算出する。旧仕様では`town`+`chome`の文字列一致で識別していたが、e-Statが同一町名を複数の
  KEY_CODEに分割しているケース（丁目のない大字。大和市では下鶴間・深見・福田・上和田・下和田が
  該当）を区別できず、地図上は別々の境界線を持つエリアが1つの巨大なエリアとして誤認識される
  不具合があったため issue#12 で変更した（`migrations/0004_chome_area_id.sql`、
  `scripts/backfill-chome-area-id.mjs`）。
- 地図画面（`public/index.html` / `app.js`）のヘッダは選択タームの全体集計（世帯数・配布数・
  配布率）と担当者フィルタ（`(地図表示)` / `(全体表示)` / 各担当者）を表示する。担当者フィルタで
  選択中以外の区画は灰色でマスクされる。世帯数0のエリア（2026-08-05時点で172地域。基本単位区
  レベルでは商業地・工業地等が単独の区画になるケースが増えるため、丁目単位の頃より件数・比率が
  大きい）はゼロ除算を避けるため担当者設定・配布記録の対象外とし、常時グレー表示（フロント・
  バックエンド`worker/records.ts`の両方でガード）。ヘッダはクリック（select/button以外の部分）
  で開閉でき、地図は`flexbox`レイアウトで残り領域を自動的に埋める。

## コマンド

「無名のデフォルト環境」は存在しない設計のため、`dev`/`deploy`は**必ず`--env <地域ID>`を指定する**
（大和市を含む全地域が`env.<地域ID>`の名前付き環境。詳細は下記「複数地域の並行運用」）。

```bash
npm install
npx wrangler dev --env 14213-yamato      # ローカル確認。.dev.vars.example を参考に .dev.vars を作成しておく
npx wrangler deploy --env 14213-yamato   # 本番デプロイ（要 Cloudflare 認証）
```

### ローカルD1の初期化

```bash
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0001_init.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0002_areas_block_level.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0003_area_manager.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0004_chome_area_id.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0006_polling_stations.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0007_comments.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0008_add_polling_station_uncertain.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0009_gps_tracks.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0010_gps_tracks_term_id.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0011_gps_tracks_distance.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0012_term_area_manager.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=migrations/0015_term_data_rev.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=regions/14213-yamato/areas.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --local --file=seed/users.sql
```

`regions/14213-yamato/areas.sql`は`chome_area_id`列を含む形で生成済みのため、上記の順序
（0004適用後に投入）であれば`migrations/0005_backfill_chome_area_id_yamato.sql`は不要（新規
まっさらなDBのみを対象とする場合。`0005`は過去に旧・無名のデフォルト環境で行った一度限りの
バックフィルの記録として残してあるだけで、新規環境では使わない）。

## シークレット・環境変数

`.dev.vars.example` を `.dev.vars` にコピーして値を設定する（`.dev.vars` はgit管理対象外）。
本番はCloudflareの `wrangler secret put <NAME>` で設定する。

| 変数名 | 用途 |
|---|---|
| `SESSION_SECRET` | ログインセッショントークンの署名鍵 |
| `AREAS_IMPORT_TOKEN` | 地域マスタ一括投入API（`POST /api/areas/import`）用の保護トークン |
| `ESTAT_APP_ID` | e-Stat GIS APIのアプリケーションID（境界データ取得用。現状未使用） |

## API: 地域マスタ一括投入（POST /api/areas/import）

外部スクリプト等からの投入を想定した専用API。通常のユーザーログイン（セッション認証）とは
別系統で、`X-Import-Token` ヘッダを `AREAS_IMPORT_TOKEN` と照合して認可する。

```bash
curl -X POST https://<デプロイ先ホスト>/api/areas/import \
  -H "X-Import-Token: <AREAS_IMPORT_TOKENの値>" \
  -H "Content-Type: application/json" \
  -d '{
    "areas": [
      { "area_id": "142131541101", "city": "大和市", "ward": "",
        "town": "中央林間", "chome": "1", "chome_area_id": "14213154101", "block": "1", "num_households": 22 }
    ]
  }'
```

- `area_id` が既存なら上書き（UPSERT）、なければ新規追加。
- 進行中タームがある場合、新規追加された area の `term_data` 行をゼロクリア状態で自動補完する
  （既存 area_id の `term_data`・実績値は変更しない）。
- `area_id` / `city` / `num_households`（数値）は必須。`ward`（区を持たない市区町村では空文字）/
  `town` / `chome` / `block`（同一丁目内で基本単位区が複数に分かれる場合の区別用通し番号）は省略可。
- `chome_area_id`（区画が属する「エリア」のID。`boundary_chome.geojson`のarea_idを想定）も省略可。
  省略時はサーバ側で自身の`area_id`にフォールバックする（空文字にはしない。複数区画が意図せず
  同一エリア扱いになる事故を防ぐため。詳細はissue#12）。
- `town` は送られた値をそのまま保存する。同じ名前のエリア（丁目のない大字の分割）は番号付きの名前
  （例: `大庭（006）`。issue#42）にしているので、`regions/<地域ID>/areas.sql` 等の生成物と同じ名前で送ること。

## 履歴・地域マスタの閲覧とCSVエクスポート

配布実績の変更履歴（`activity_log`）と地域マスタ（`areas`）は、それぞれ画面上での一覧表示に加え、
CSVダウンロードに対応している（スプレッドシートでの目視確認・手元バックアップ用途を想定）。

- **`public/history.html`**（メニューの「履歴一覧」）: いつ・誰が（記録者＝記録したログインユーザー。
  区画担当とは限らない）・どの区画で何枚増減したかの時系列ログ。タームで絞り込み可能。`GET /api/activity-log?term_id=<id>`（`term_id`省略で全ターム）
  と `GET /api/activity-log/export?term_id=<id>`（同内容のCSV）。
- **区画のポップアップの「履歴」**（`public/app.js` の `openAreaHistory`）: 表示中のターム・その区画の、実績の増減（`activity_log`）と
  区画担当の変更（`assignee_log`。`migrations/0019_assignee_log.sql`）を合わせて新しい順に表示する。
  `GET /api/area-history?term_id=<id>&area_id=<id>`（全員）。`assignee_log`には区画担当が実際に変わった区画だけを、
  担当の更新と同じトランザクションで追加する（`worker/records.ts` の `assigneeLogStatement`。区画担当を変える処理を
  増やすときは必ず使うこと）。エリア担当の設定による一括の置き換えは含み、エリア担当そのものの変更と、
  新ターム開始時の引き継ぎは含まない。0019より前の担当変更は記録が無い。
- **`public/areas.html`**（メニューの「地域マスタ一覧」）: 町丁目・区画・世帯数に加え、
  **進行中タームのエリア担当・区画担当・配布数・配布率**を表示（`GET /api/areas/with-terms`。進行中
  タームが無ければ空欄・0）。CSVエクスポート（`GET /api/areas/export`）は`area_id`等の列も含む。
  「対象」列は区画担当が設定済み（＝配布計画の対象）かどうか。単純な地域一覧だけが欲しい場合は
  `GET /api/areas`（term列なし）も残してある（`areas.area_manager_*`は旧仕様の残置列で、現在の
  エリア担当ではない点に注意）。
- CSVはUTF-8 BOM付き・CRLF改行（Excelでの文字化け対策）。ダウンロードはセッショントークンを
  `Authorization`ヘッダで送る必要があるため、単純な`<a href>`ではなく`fetch`→Blob→
  `URL.createObjectURL`で実装している（`public/history.js` / `public/areas.js`）。
- 上記いずれもセッション認証必須（管理者に限らず全ログインユーザーが閲覧可）。
- **未対応**: データの直接編集・削除（記録の取消のみなら、逆方向deltaを`POST /api/record`で
  追記すれば実質的に補正できるが、それを行うUIはまだ無い）。

## エリア担当・区画担当と配布計画（2026-11、migrations/0012で変更）

- **エリア担当・区画担当はどちらもターム単位**の計画情報で、`term_data`の`area_manager_id/name`・
  `assignee_id/name`に区画行ごとに持つ（エリア担当は同一ターム・同一エリア〈`chome_area_id`〉内の
  全区画に同じ値を複製）。旧仕様ではエリア担当を`areas.area_manager_*`（全ターム共通）に1つだけ
  持っていたが、タームごとに管理すべき情報のため`migrations/0012_term_area_manager.sql`で移行した
  （移行時点の`areas`の値を全タームへコピー）。`areas.area_manager_*`列は外部キー制約付きでSQLiteでは
  DROPできないため残置しているが、参照・更新はしない。
- **配布計画の対象（予定配布エリア）＝区画担当が設定済みの区画**（エリア担当の有無は問わない）。
  区画担当が未設定の区画は配布記録不可・ヘッダ集計対象外。
- **不変条件: 配布実績が1以上の区画には必ず区画担当がいる。** 以下で保証している（`worker/records.ts`）。
  - `recordDistribution`: 区画担当が未設定の区画への記録を拒否。
  - `setAssignee`: 実績が1以上の区画を未担当にする操作を拒否（実績を0に戻せば可）。
  - `setAreaManager`: エリア担当を設定するとエリア内の区画担当をその人に、未設定にすると区画担当も
    未設定に一括上書きする（エリアを配布計画外にする運用のため）。ただし**実績が1以上の区画は
    どちらの場合も区画担当・実績を残す**。進行中タームのみ変更可（`term_id`必須）。
- **地図の塗り**（`public/app.js`の`styleForArea`。色・濃度は`worker/config.ts`）:
  世帯数0＝濃いグレー／区画担当なし＝グレー／区画担当あり・実績0＝塗りなし／実績あり＝青（初期設定）
  （配布率10%以下は透明度25%で横ばい、90%で最濃）。
- **「設定」メニュー**（`public/settings.html`。全員）: 実績がある区画の色（選択肢は`worker/config.ts`の
  `ASSIGNED_FILL_COLORS`）と、地図を開いたときの担当者フィルタ・チェックボックスの初期状態を選ぶ。
  端末ごとの設定で、`localStorage`に保存する（`public/settings-store.js`。DBには持たない）。
- ヘッダのログイン名を押すと、担当者フィルタが自分になる（もう一度押すと全体表示）。
- 新ターム開始で引き継ぎ元タームを選ぶと、エリア担当・区画担当の両方をコピーする（実績は0から）。
- データクリア（ターム削除）はそのタームの`term_data`ごと削除するため、他タームのエリア担当には
  影響しない（旧仕様では全区画のエリア担当を初期化していた）。
- 利用者向けの説明はメニューの「使い方」（`public/help.html`・`public/help.css`）にある。
  仕様を変えた場合はこちらも合わせて更新すること。

## 画面同期と楽観的排他制御（migrations/0015）

複数人が同時に運用しても、他の人の更新が画面に反映され、知らずに上書きしないようにする仕組み。
常時接続や定期的な問い合わせは行わず（Workers・D1無料プランの上限を消費しないため）、必要なときだけ差分を取る。

- `term_data.rev`（変更番号）: 担当・エリア担当・実績を更新するたびに「そのタームの最大値＋1」を付ける
  （`worker/records.ts`。エリア担当の一括更新ではエリア内の全区画に同じ番号）。`term_data.updated_by_name` は
  最後に更新した人の名前。索引 `idx_term_data_term_rev (term_id, rev)`。
- **画面同期**: 画面は受け取った最大の rev を覚えておき、区画をタップしてポップアップを開く直前と、画面に
  戻ったとき（`visibilitychange`）に `GET /api/term-data/changes?term_id=&since=` で「それより新しい行」
  （変更履歴ではなく各区画の現在の状態）だけを取得して反映する。応答には現在の進行中タームも含め、他の人が
  新タームを開始していれば知らせて切り替える。コメント（ピン）は対象外（再読み込み時に反映）。
- **楽観的排他制御**: 保存（`/api/record`・`/api/assignee`・`/api/area-manager`）時に、画面が開いた時点の
  rev を `expected_rev` で送る。サーバーは rev が一致する場合だけ更新し（判定は UPDATE 文の条件に含めて原子的に
  行う）、一致しなければ `409 { conflict: true, rows: [最新の行] }` を返す。画面は最新の内容で表示し直し、
  「◯◯さんが先にこの区画を更新しました（区画累計配布 20 → 35世帯）」と知らせる。エリア担当はエリア内の
  区画の rev の最大値で判定する。`expected_rev` を送らない場合も、サーバーが読んだ時点の rev で判定するので、
  同時記録による実績の上書きは起きない。
- 区画を開いただけでは書き込みは発生しない（以前試した編集ロック方式は、開くたび・延長のたびに書き込みが
  発生し、無料プランの書き込み上限を圧迫するうえ不具合も出たため取り消した。0013・0014 は欠番）。
- **区画データの端末キャッシュ**: 全区画の取得（`GET /api/term-data`）は1回で区画数×2行（藤沢で約1.1万行）を
  読み、地図を開くたびに行うと D1 無料枠の読み取り上限（1日500万行）に迫った（2026-12-05に76%の警告）。
  そこで画面は取得した区画データと最大の rev を IndexedDB に保存し、次に開いたときはそれを表示してから
  上の差分取得だけを行う（`public/app.js` の「区画データの端末キャッシュ」）。次の場合は全件を取り直す:
  デプロイした版（`DEPLOYED_VERSION_ID`。`/config.js`）が変わった／全件取得から24時間たった／
  差分取得の応答の `max_rev`（サーバーの最大の rev）が手元より小さい（DBをバックアップから戻した等）。
  このため **rev を上げずに `term_data` や `areas` を書き換えた場合（SQLの手作業等）は、デプロイするまで
  （最長24時間）画面に反映されないことがある**。`POST /api/areas/import` は進行中タームの全区画の rev を上げる。

## ユーザーマスタの管理（画面での追加・修正・削除、CSVインポート/エクスポート、管理者限定）

`users`テーブル（ログインID・氏名・権限・合言葉・有効フラグ）は、これまでSQLを直接叩く以外に
管理手段が無かったため、`public/users.html`（メニューの「ユーザー管理」。管理者ロールのみ表示）
から一覧確認・明細単位の追加/修正/削除・CSVでの一括追加/修正ができるようにしてある。

- `GET /api/users`: 一覧（`user_id`, `name`, `role`, `active`。合言葉は含まない）
- `GET /api/users/export`: 同内容のCSV。**`passphrase`列は常に空欄**で出力する
  （ダウンロードしたファイルに現在の合言葉を平文で載せないため）
- `POST /api/users/import`: CSV（`Content-Type: text/csv`、生テキストをそのままPOST）を読み込み、
  `user_id`が既存ならUPSERT、なければ新規追加。ヘッダは`user_id,name,role,active,passphrase`
  （`user_id`, `name`のみ必須）。
  - `passphrase`列を空欄にすると、既存ユーザーの合言葉は変更しない。新規ユーザーは必須
  - `role`省略時は「一般」、`active`省略時は`1`（ログイン可）として扱う
  - 想定運用: CSVダウンロード→表計算ソフトで編集（変更する合言葉のセルだけ入力）→アップロード
- 明細単位の操作（画面の「追加」「修正」「削除」。`worker/users.ts`）
  - `POST /api/users`: `{name, role, passphrase}`で1人追加。`user_id`は自動採番（管理者`adminNN`・一般`userNN`、
    NNは2桁ゼロ埋めで「その権限の登録人数＋1」。使用済みなら空き番号まで進める）。ログイン可で登録
  - `PUT /api/users/:id`: `{name, role, active, passphrase}`で修正。`passphrase`空欄なら変更しない。
    自分自身を一般にする・ログイン不可にすることは拒否（管理者の締め出し防止）
  - `DELETE /api/users/:id`: 削除。自分自身と、担当（`term_data`・`areas`）・配布記録・軌跡・ビラ入出庫・
    コメント・計画文書の履歴などから参照されているユーザーは409で拒否（「ログイン不可にしてください」と案内）
- 以上すべて`requireAdmin`（管理者ロールのセッション）必須。`POST /api/areas/import`とは異なり
  外部スクリプト向けの専用トークンではなく、ブラウザからの管理者操作を想定した設計。

## 地図コメント機能（issue#24）

地図上の任意地点にコメント（ポスト禁止・ポスター候補・その他）を記録できる。
term/areaに紐付かない独立データ（`comments`テーブル、投票所と同じ思想）で、全ターム共通で
表示・編集される。API本体は`worker/comments.ts`、`GET/POST /api/comments`・
`PUT/DELETE /api/comments/:id`。編集・削除に管理者権限は不要（`requireAuth`のみ。
担当者設定と同じ運用方針）。

画像添付は当初検討したがオーバースペックのため見送り、R2バケットも使用しない
（2026-08時点）。

## GPS移動軌跡の記録・照会機能

配布員が実際にどのルートを歩いたかを記録し、事後的に地図上で確認できる機能。ヘッダの
「🔴」ボタンで記録開始/終了、記録中は地図上にリアルタイムで軌跡線を描画する。ハンバーガー
メニューの「軌跡照会」から日付範囲を指定して過去の軌跡を表示・消去できる。

- API本体は`worker/gps_tracks.ts`。`gps_tracks`（記録セッション単位）と`gps_track_points`
  （座標点単位）にテーブルを分割している（`migrations/0009_gps_tracks.sql`）。
  `POST /api/gps-tracks/start` / `POST /api/gps-tracks/:id/points`（座標点のbatch送信） /
  `POST /api/gps-tracks/:id/stop` / `GET /api/gps-tracks?from=&to=&user_id=`。
- 位置情報取得はブラウザの`watchPosition`に依存するため、**タブがフォアグラウンドでないと
  記録は継続できない**（意図的な制約。バックグラウンド対応はしていない）。記録中は
  `navigator.wakeLock`で画面ロックを防止し、タブが非表示になった場合は記録を自動停止する。
- 位置情報の取得に失敗したとき（現在地表示・軌跡記録とも）は、`public/app.js`の
  `notifyGeolocationError`が原因（許可なし／取得不能）を表示し、「使い方」の「よくある質問」
  （`public/help.html#faq-location`。iPhone・Androidの設定方法）を開くか尋ねる。設定ミスによる
  問い合わせが多いため。
- 座標点はクライアント側で20秒間隔程度でバッファし、まとめてサーバーに送信する
  （`public/app.js`の`flushTrackBuffer`）。STOP時は残りを送信しきってから記録終了を確定する。
- 軌跡照会の閲覧権限: 一般ユーザーは自分の軌跡のみ、管理者は全ユーザー分（またはユーザーを
  選んで）閲覧できる（`worker/gps_tracks.ts`の`queryTracks`でサーバー側が強制する。フロントの
  ユーザー選択欄は管理者にのみ表示するだけで、権限の実体はサーバー側判定）。
- `gps_tracks.term_id`（`migrations/0010_gps_tracks_term_id.sql`）で記録開始時点の進行中タームに
  紐づく。クライアントの選択タームではなく`startTrack`がサーバー側で`status = '進行中'`のタームを
  判定して設定するため、進行中タームが無い状態で記録した場合は`NULL`のまま。タームが（新タームの
  開始で）完了扱いになっただけでは軌跡データは削除されないが、データクリア画面での明示的な
  ターム削除（`worker/reset.ts`の`deleteTerm`）では該当ターム分の軌跡データも削除される。
- 記録終了時刻（`ended_at`）が未確定のまま孤立したtrack（タブを閉じる等でSTOPされなかった場合）
  は、次回同ユーザーがSTARTした際に確定するが、その時刻は「次回start時刻」ではなく
  「そのtrackの最終`recorded_at`」を使う。軌跡照会は各trackの記録時間（`duration_seconds`、
  `ended_at`未確定時は同様に最終`recorded_at`にフォールバックして計算）を返し、フロントは
  選択期間の累計時間をモーダルに表示する（日付・対象ユーザー変更のたびに再計算）。この
  再計算では`GET /api/gps-tracks?...&summary=1`を使い、座標点（`points`）を含まない軽量な
  レスポンスを取得する。長期間・多人数分の座標点を毎回まるごと返すと1タームで数十万点規模に
  なり得るため（想定利用規模での試算では1タームあたり数十MB相当）、座標点が実際に必要な
  「表示」ボタン押下時（`summary`無し）とは経路を分けている。
- データの保持期間は無期限（自動削除の仕組みは無い。上記のデータクリア画面での明示的な
  ターム削除を除く。2026-08時点）。

## ビラ管理（倉庫の在庫と入出庫、migrations/0018）

メニューの「ビラ管理」（`public/flyers.html`）で、倉庫ごとのビラの在庫を見て入庫・出庫を記録し、入出庫の履歴を見る。
倉庫の追加・修正・削除は管理者だけで、ビラ管理画面上部の「倉庫管理」（`public/warehouses.html`）から行う。
サーバー側は `worker/flyers.ts`。

| API | 権限 | 内容 |
|---|---|---|
| `GET /api/flyer-warehouses` | 全員 | 削除されていない倉庫と在庫 |
| `POST /api/flyer-warehouses`・`PUT`/`DELETE /api/flyer-warehouses/:id` | 管理者 | 倉庫の追加・修正・削除 |
| `POST /api/flyer-warehouses/:id/transactions` | 全員 | 入庫・出庫の記録（`kind`: `in`/`out`、`quantity`: 1以上の整数、`memo`） |
| `GET /api/flyer-warehouses/:id/transactions` | 全員 | 入出庫の履歴（新しい順） |

- テーブルは `flyer_warehouses`（倉庫）と `flyer_transactions`（入出庫の履歴）。**在庫は列で持たず、入庫の合計−出庫の合計で求める**
  （履歴が正本で、在庫の値と履歴が食い違うことがない）
- 出庫は在庫を超えられない。在庫の判定と追加を1つの `INSERT … SELECT … WHERE` で行うので、同時に出庫しても在庫はマイナスにならない
- 倉庫の削除は `deleted = 1` にするだけ（一覧に出さず、入出庫もできなくする。倉庫の行と履歴は残る）
- 住所リンクは https の Google マップのURL（`maps.app.goo.gl` の共有リンク、`www.google.com/maps/…` など）だけを受け付ける
  （画面でそのままリンクにするため、`javascript:` などを登録させない）

## 行政区域データの追加・基本単位区単位への格上げ手順

大和市（`seed/areas_yamato.sql`）は以下の手順で追加した（2026-08に丁目単位から基本単位区単位へ
格上げ済み）。新しい市区町村を追加する場合も同じ手順で行える。**基本単位区データは町丁・字等と
異なり市区町村単位でしかダウンロードできない**（都道府県単位でまとめて配布されていないため、
対象市区町村ごとに1回ずつダウンロードが必要）。

1. **境界データのダウンロード**（API key・利用者登録不要。ダウンロードのみなら
   `ESTAT_APP_ID` は不要で、e-Statのページ操作をURLで代替しているだけ）:
   ```bash
   curl -L -o city14213.zip \
     "https://www.e-stat.go.jp/gis/statmap-search/data?dlserveyId=B002005212020&code=14213&coordSys=1&format=shape&downloadType=5&datum=2011"
   # dlserveyId=B002005212020: 令和2年国勢調査 小地域(基本単位区)境界データ
   #   （町丁・字等は dlserveyId=A002005212020 で都道府県単位ダウンロードだったが、
   #     基本単位区はBから始まるIDで、市区町村単位でしかダウンロードできない）
   # code: 総務省「全国地方公共団体コード」の5桁市区町村コード（大和市=14213。
   #   政令指定都市は区ごとに別コード、例: 横浜市鶴見区=14101）
   unzip city14213.zip -d extracted   # r2kb14213.shp / .dbf / .shx / .prj が展開される
   ```
2. **GeoJSONへ変換**（`npx mapshaper` を使用。ビルド不要、都度npxで取得可能）:
   ```bash
   npx mapshaper -i extracted/r2kb14213.shp -o format=geojson city14213.geojson
   ```
3. **地域データへ整形**（基本単位区は市区町村単位ダウンロードのため、通常は対象市区町村分の
   フィーチャのみ。念のため`CITY_NAME`で取り違え検知は行う）。属性の対応:
   - `KEY_CODE`（桁数は区画により異なる）→ `area_id`（そのまま使える。e-Stat標準地域コード）
   - `S_NAME`（例: `中央林間一丁目`。町丁・字等と同じ形式）→ `town` + `chome` に分割
     （末尾の漢数字+`丁目`を算用数字に変換。政令指定都市（横浜市・川崎市・相模原市）は
     `CITY_NAME` が `川崎市多摩区` のように市区一体で入っているため `city`/`ward` に分割が
     必要。それ以外の市（大和市・平塚市等）は区を持たないため `ward` は空文字でよい）
   - 同一丁目内で基本単位区が複数に分かれる場合、`area_id`をソートした順に `block`
     （1, 2, 3...）を採番する。**e-Statの公式な区画番号ではなく本システム独自の表示用連番**
     （1区画のみの丁目は空欄のまま）。KIHON1〜3等のe-Stat内部コードは列によって桁の意味が
     一貫しないため、区画の一意な識別には使っていない。
   - `SETAI`（世帯数）→ `num_households`（国勢調査の実数。大和市の場合秘匿処理〈`X`等の
     非数値〉は確認されなかった。全区画で数値が入っている）
   - **注意**: 河川・鉄道等で分断された飛び地は同一 `KEY_CODE` で複数ポリゴンに分かれて
     いることがある（大和市では基本単位区レベルで0件だったが、他市区町村では起こりうる）。
     `area_id` はDB側でPRIMARY KEYのため、世帯数を合算し、ジオメトリはMultiPolygonとして
     1レコードにマージする必要がある。
   - `chome_area_id`（区画が属する「エリア」のID）→ `scripts/lib/estat-boundary.mjs`単体では
     暫定的に自分自身の`area_id`を設定する（1区画=1エリア扱い）。`npm run new-region`でエリア境界
     レイヤーを有効にした場合は、この直後に町丁・字等境界データ（後述）との空間結合で自動算出される。
4. **投入**: 整形したデータを `POST /api/areas/import` へPOST（本APIの仕様は下記参照）。
   併せて `regions/<地域ID>/areas.sql` としてSQLも保存しておくと、DBを作り直しても再現できる。
5. **境界GeoJSONの配置**: 抽出したfeatureを `public/data/regions/<地域ID>/boundary.geojson`
   として保存する（`npm run new-region`を使う場合は下記「複数地域の並行運用」の通り自動で
   行われるため、この手順は`scripts/lib/estat-boundary.mjs`を単体実行する場合のみ手動で行う）。

**「エリア」（chome_area_id・area_manager単位）境界データの取得（issue#12対応）**: 「エリア」は
町丁・字等単位の境界データ（`dlserveyId=A002005212020`、**都道府県単位ダウンロード**）から取得する。
基本単位区データとURL構築ロジックは共通で、`dlserveyId`とダウンロード単位（市区町村コード→
都道府県コード）だけが異なる:

```bash
curl -L -o pref14.zip \
  "https://www.e-stat.go.jp/gis/statmap-search/data?dlserveyId=A002005212020&code=14&coordSys=1&format=shape&downloadType=5&datum=2011"
# dlserveyId=A002005212020: 令和2年国勢調査 町丁・字等境界データ（都道府県単位ダウンロード）
# code: 都道府県コード2桁（市区町村コードの先頭2桁と同じ。大和市=14213なので神奈川県=14）
unzip pref14.zip -d extracted   # r2ka14.shp 等が展開される（対象都道府県の全市区町村分を含む）
```

抽出・整形ロジック（`CITY_NAME`絞込み・丁目パース・世帯数合算等）は`extractMunicipality`と共通で、
出力プロパティのみ`boundary_chome.geojson`のスキーマ（`area_id`/`city`/`ward`/`town`/`chome`/
`num_households`、`block`列なし）に組み替える（`scripts/lib/estat-boundary.mjs`の
`extractChomeBoundary`/`fetchChomeBoundary`）。区画（基本単位区）とエリア（この境界データ）の
対応付けは`scripts/lib/geo.mjs`の`assignChomeAreaIds`（代表点による空間結合）で行う。

`npm run new-region`はこの一連の流れ（取得→空間結合→`chome_area_id`のUPDATE文生成）を自動で
行う（下記「複数地域の並行運用」参照）。単体で実行・再取得したい場合:

```bash
npm run fetch-boundary-data -- --region 202704-hiratsuka --city 平塚市 --cityCode 14206
# 政令指定都市の区の場合: --city 横浜市鶴見区 --cityCode 14101
# エリア境界（boundary_chome.geojson）だけ再取得したい場合は --chome-only を付ける
npm run fetch-boundary-data -- --region 202704-hiratsuka --city 平塚市 --cityCode 14206 --chome-only
```

`--cityCode` は総務省「全国地方公共団体コード」で確認できる5桁市区町村コード。
`regions/<地域ID>/areas.sql` と `boundary.geojson`（`--chome-only`時は`boundary_chome.geojson`）
が生成される（下記「複数地域の並行運用」参照）。

既にデプロイ済みの地域へ後からエリア機能を追加したい場合は`scripts/backfill-chome-area-id.mjs`
（大和市の`chome_area_id`もこれで算出した）を使う:

```bash
npm run backfill-chome-area-id -- --region 14213-yamato --city 大和市 --cityCode 14213
```

`regions/<地域ID>/areas.sql`（フレッシュDB向け）と`migrations/backfill_chome_area_id_<地域ID>.sql`
（既存DB向けのグループ化UPDATE文。出力後にmigrations/の連番規則に合わせて手動リネームすること）
が生成される。

## 複数地域の並行運用

大和市を含む全ての市区町村が、独立したCloudflare Worker・D1データベースを持つ「[named
environment](https://developers.cloudflare.com/workers/wrangler/environments/)」
（`wrangler.jsonc`の`env.<地域ID>`ブロック）として追加される。**「無名のデフォルト環境」は
存在しない**（`wrangler.jsonc`のトップレベルは`main`/`compatibility_date`/`assets`という
全env共通の土台のみを持ち、`d1_databases`を持たない。`--env`無しで`wrangler dev`/
`wrangler deploy`を実行するとDBバインディングが無く意図的に失敗する）。ロジック
（`worker/*.ts`・`public/app.js`等）は全地域で共通のまま。

**地域IDの命名規則**: 総務省「全国地方公共団体コード」5桁 + `-` + ローマ字市名（例:
`14213-yamato`、`14206-hiratsuka`）。先頭2桁が都道府県コードのため、地域IDを文字列ソート
すると都道府県単位でまとまる。

**地域固有の値は`wrangler.jsonc`の`env.<id>.vars`として持たせ、`/config.js`は
`worker/config.ts`の`buildConfigResponse()`が`env`から動的生成する**（表示名・地図初期座標・
ズーム・チョーム境界レイヤーの有無）。色・しきい値等の見た目パラメータは全地域共通として
`worker/config.ts`に一本化してある。境界GeoJSONも`public/data/regions/<地域ID>/boundary.geojson`
という地域ごとに固有のパスに恒久的に配置され、`public/config.js`のような「地域を切り替えたら
上書きする」可変ファイルは存在しない（誤って`git add -A`しても別地域の内容が混入する事故が
構造的に起こらない）。

### 対話スクリプトで新しい地域を追加する

```bash
npx wrangler login   # 初回のみ。Cloudflareアカウントへの認証が必要
npm run new-region
```

対話形式で以下を順に行う（`Ctrl+C`で中断しても、地域IDを指定して再実行すれば完了済みの
ステップはスキップして続きから再開できる）:

1. 地域ID（例: `14213-yamato`）・表示名・e-StatのCITY_NAME・5桁市区町村コードを入力
2. 境界データ・地域マスタの収集（e-Statから自動取得 or 手動で`regions/<id>/`に用意）し、
   `public/data/regions/<id>/boundary.geojson`へ恒久的に配置
3. 境界データのbboxから地図初期座標を自動算出（上書き可）
4. エリア境界（丁目単位の境界線・area_manager機能の単位）レイヤーをこの地域で有効にするか確認
   （既定は有効。e-Statの町丁・字等境界データから自動取得し、区画〈基本単位区〉との空間結合で
   `chome_area_id`を自動算出する。取得に失敗した場合は`regions/<id>/boundary_chome.geojson`の
   手動配置にフォールバックする）
5. 初期管理者ユーザーを1名だけ登録（以降の担当者追加はデプロイ後に`/users.html`のCSV
   インポートで行う）
6. D1データベースを新規作成し、`wrangler.jsonc`に`env.<id>`ブロック（`vars`込み）を追記
7. マイグレーション・地域マスタ・管理者ユーザーを新D1へ投入
8. `SESSION_SECRET`・`AREAS_IMPORT_TOKEN`を自動生成し`wrangler secret put`で設定
   （値は画面に表示されない）
9. **ここまでの入力内容を一覧表示し、「この内容でデプロイしてよいか」を確認**
10. 確認後`wrangler deploy --env <id>`を実行。`regions/<id>/polling_stations.csv`が
    用意されていれば、デプロイ直後に新規管理者アカウントでログインして
    `POST /api/polling-stations/import`へ自動投入する（測地系自動補正込みの既存ロジックを
    そのまま再利用するため、Node側でCSVを直接SQL化することはしない）。ファイルが無ければ
    投票所データは空のまま（初期値）で、後から`/polling-stations.html`で追加できる。

- 各地域の設定は `regions/<地域ID>/`（`meta.json`・`areas.sql`・任意で`polling_stations.csv`）
  にまとめて保存される。境界GeoJSONは`public/data/regions/<地域ID>/`配下。**合言葉などの秘密情報は
  どちらにも保存されない**（OS一時ディレクトリ経由でD1に投入・ログイン確認後、即メモリから
  破棄する設計）。
- スクリプト本体は `scripts/new-region.mjs`（オーケストレーション）、
  `scripts/lib/estat-boundary.mjs`（境界データ取得・整形。区画・エリア境界の両方）、
  `scripts/lib/geo.mjs`（区画↔エリアの空間結合）、
  `scripts/lib/wrangler-jsonc.mjs`（`wrangler.jsonc`への安全な追記）、
  `scripts/lib/geojson-bbox.mjs`（bbox中心計算）に分かれている。
- e-Statの自動取得には`www.e-stat.go.jp`へのネットワーク到達性が必要。到達できない環境
  （一部のサンドボックス等）では対話中に「手動で用意してください」と案内されるので、
  上記「行政区域データの追加・基本単位区単位への格上げ手順」に沿って別環境で用意したファイルを
  `regions/<id>/`に置いてから再開する。

### 既存の地域に市区町村を追加する

1つの地図（同じURL・D1・利用者）で、隣の市区町村も扱えるようにする手順。旭区（`14112-asahi`）に横浜市緑区を
追加したときのもの（2026-12）。区ごとの閲覧制限や集計は無いので、別のチームで運用するなら`npm run new-region`で分ける。

```bash
npm run add-municipality -- --region 14112-asahi --city 横浜市緑区 --cityCode 14113
```

- 境界データ（`regions/`と`public/data/regions/`の`boundary.geojson`・`boundary_chome.geojson`）に追加分を足し、
  D1に流す`regions/<地域ID>/add-<市区町村コード>.sql`を作る。D1への適用とデプロイは行わない。繰り返し実行してよい。
- SQLは`areas`と、進行中タームの`term_data`（担当なし・実績0）に追加分の行を足すだけで、既存の行は変えない。
  **その地域専用なので`migrations/`には置かない**（他の地域に流すと、そこに緑区が混ざる）。
- `wrangler.jsonc`の`vars`も見直す: `REGION_DISPLAY_NAME`、`REGION_CITY_NAMES`（住所検索で補う市区町村名の配列。
  省略時は`REGION_DISPLAY_NAME`の1件）、`SHORTCUT_NAME`、`MAP_CENTER_LAT`/`LNG`（中心はスクリプトが表示する）。
- ヘッダの「全世帯数」は両方の合計になり、予定枚数の「全世帯数に対する割合」はその分下がる。予定・実績の枚数は変わらない。
  完了済みタームには追加分の行が無いので、過去の集計は変わらず、追加分は境界線だけが表示される。
- 投票所の取り込みは全件入れ替えなので、追加するときは両方の市区町村分を1つのCSVにまとめる。
- 新しいDBに入れ直すときは、`areas.sql`・`chome_area_id.sql`の後に`add-<市区町村コード>.sql`を流す。
- 追加した地域では`fetch-boundary-data`・`backfill-chome-area-id`を使わないこと（1つの市区町村だけの内容で上書きされる）。

反映は、バックアップ → SQLの適用 → デプロイの順に続けて行う。

```bash
npx wrangler d1 export bm-posting-db-14112-asahi --env 14112-asahi --remote --output=<バックアップ先>/14112-asahi_before_add-14113.sql
npx wrangler d1 execute bm-posting-db-14112-asahi --env 14112-asahi --remote --file=regions/14112-asahi/add-14113.sql
npx wrangler deploy --env 14112-asahi
```

取り消す場合は、バックアップを取ってから緑区を含まない版をデプロイし、`regions/14112-asahi/remove-14113.sql`を適用する
（緑区で記録した担当・実績・配布履歴も消える）。**`areas`の行を、索引を作らずに直接まとめて削除しないこと。**
1行ごとに外部キーの確認で`term_data`・`activity_log`の全行が読まれ、D1無料枠（全地域合計で1日500万行）を一度で超える
（2026-12-14に検証環境で6,451区画を消したとき、約4,046万行を読んだ）。

## ホーム画面に追加したときの名前とアイコン

`worker/shortcut.ts`が、地域ごとのマニフェスト（`/manifest.webmanifest`）を返し、地図とログイン画面の
`<title>`・`apple-mobile-web-app-title`を地域名に置き換える。名前は`REGION_DISPLAY_NAME`から作る
（「横浜市旭区」→「旭」）。変えたい地域は`wrangler.jsonc`の`vars`に`SHORTCUT_NAME`を書く（stagingは「検証」）。

アイコンは全地域共通で、元絵は`public/icons/icon.svg`。絵を変えたら、`public/apple-touch-icon.png`（180px）と
`public/icons/`のPNG（192px・512px・maskable）も描き出し直すこと。maskableはAndroidの丸型切り抜き用で、
背景以外を88%に縮小し、支柱を下端まで伸ばしてある。

## 既知の制約・今後の作業

- **`npm run new-region` は実際のCloudflare操作（D1作成・Secrets設定・deploy）を伴う箇所を
  実機（Cloudflare認証情報がある環境）で検証できていない**。境界データの変換ロジック
  （漢数字丁目のパース・複数ポリゴンのマージ・世帯数合算・空間結合）は`npm test`の単体テスト
  （`scripts/lib/*.test.mjs`）でカバーしているが、初めて新しい地域を追加する際は各ステップの
  出力（特に`wrangler d1 create`の`database_id`抽出）を確認しながら進めること。想定外のwrangler
  出力形式で`database_id`の自動抽出に失敗した場合は、出力を貼り付けて手動入力できるようにしてある。
- **エリア境界（chome）データの自動取得は、政令指定都市の区での動作が実データ未検証**。
  基本単位区データと同じ`CITY_NAME`規則（例:「横浜市鶴見区」）が町丁・字等境界データ側でも
  成立する前提でロジックを組んでいるが、実際に横浜市・川崎市・相模原市の区を追加する際は
  取得結果（`regions/<id>/boundary_chome.geojson`の件数・空間結合の警告件数）を確認すること。
  取得や空間結合に失敗しても`npm run new-region`自体は停止せず、手動配置へのフォールバック
  導線に落ちる。
- **現時点の対象地域は大和市のみ**（`env.14213-yamato`）: 横浜市の区単位プレースホルダデータは
  削除済み（世帯数が概算で正式なものではなかったため）。他市区町村を追加する場合は上記
  「複数地域の並行運用」の`npm run new-region`で、大和市と同様にe-Stat由来の基本単位区単位の
  正式データとして追加する。
- **世帯数0の地域がある**: 大和市3,094地域のうち172地域（例: `142130001301` 下鶴間一丁目1区画、
  `1421320031` 福田。商業地・工業地等と思われる）は世帯数が0。基本単位区は丁目よりさらに
  細かいため、丁目単位の頃（2地域）より件数・比率が増えている。配布率計算がゼロ除算になる
  問題があったため、これらの地域は担当者設定・配布記録の対象外とし（`POST /api/assignee` /
  `POST /api/record` をバックエンドで拒否）、地図上も常時グレーで固定表示している
  （`worker/records.ts`、`public/app.js` の `styleForArea`）。
- **e-Stat GIS APIの`ESTAT_APP_ID`は未取得**: 上記の境界データダウンロードは`ESTAT_APP_ID`
  無しで行えたため実質的な支障はないが、プログラムからの動的検索等でe-Stat GIS APIを
  正式に呼び出す場合は別途アプリケーションID登録が必要（登録はe-Stat利用者本人でないと
  行えないため未取得のまま）。
- 境界GeoJSON（大和市3,094地域で約2.0MB。丁目単位〈136地域・約350KB〉から件数・サイズとも
  大幅に増加）は簡易な地図表示には十分だが、対象自治体を増やすとデータ量が線形に増えるため、
  必要に応じてmapshaperの`-simplify`等での簡略化を検討する。
## 本番環境

機能を修正したら、必ず検証環境（`npx wrangler deploy --env staging`）で動作確認し、ユーザーの指示を受けてから
各地域へデプロイする（手順は`CLAUDE.md`の「デプロイの手順」）。

各地域のデプロイ情報（Worker名・D1データベース名・URL）は`wrangler.jsonc`の`env.<地域ID>`
ブロックを参照。大和市は`env.14213-yamato`（Worker名`bm-map-posting-14213-yamato`、D1名
`bm-posting-db-14213-yamato`）。旧・無名のデフォルト環境（Worker`bm-map-posting`、D1
`bm-posting-db`）はこのリファクタリングに伴い廃止し、`npm run new-region`（地域ID:
`14213-yamato`）による再プロビジョニングに置き換えた（既存データはテスト運用段階だったため
引き継がず、管理者ユーザーも新規作成。詳細は上記「複数地域の並行運用」）。
`SESSION_SECRET` / `AREAS_IMPORT_TOKEN`は地域ごとに`wrangler secret put --env <id>`で
個別設定される（値はCloudflareダッシュボード側でのみ保持。再発行する場合は
`POST /api/areas/import`を使う外部スクリプト側の設定も合わせて更新すること）。

### 計画文書（D1＋R2）

メニューの「計画参照」（`public/plans.html`・`public/plans.js`・`worker/plans.ts`）は、地域ごとに1つの
Markdown文書を表示する（2.0で、PDFの一覧から作り替えた）。閲覧・変更履歴は全員、編集は管理者のみ。

- 本文はD1の`plan_revisions`（`migrations/0017_plan_document.sql`）に、保存のたびに全文を1行ずつ追加する
  （版番号`rev_id`の最大値が最新版）。保存時は、編集を始めた時点の版番号が最新版のままの場合だけ追加する
  （楽観的排他制御。他の管理者が先に保存していたら409）。
- 保存時に入力する「変更内容の要約」の案は、画面側で差分から規則ベースで作る（`public/plan-diff.js`。
  テストは`scripts/lib/plan-diff.test.mjs`）。外部のサービスには送らない。
- Markdownの描画は marked、無害化は DOMPurify（どちらも unpkg からバージョン固定・SRI付きで読み込む）。
- 文書中の画像・添付ファイルは地域ごとのR2バケット`bm-posting-plans-<地域ID>`（stagingは
  `bm-posting-plans-staging`）の`assets/<ランダムID>/<ファイル名>`に置き、文書中では
  `/plans/file/<キー>`で参照する。画像は認証付きの`GET /api/plan/files/<キー>`で画面が取り込み、
  添付ファイルは`SESSION_SECRET`で署名した5分間だけ有効なURLで開く（`SESSION_SECRET`を変えると
  発行済みのURLは使えなくなるが、画面から開き直せばよい）。参照されなくなったファイルも、過去の版から
  参照されるため削除しない。
- 1.3〜1.4でアップロードしたPDFは、ファイル名そのもののキーでバケットに残してある。版がまだ1つも無い間は、
  それらへのリンク一覧を入れた初版の案を表示する（管理者が保存すると第1版になる）。
- `wrangler.jsonc`に書いたバケットが無いとデプロイが失敗するため、新しい地域では`npm run new-region`が
  D1と一緒に作成する（手動なら`npx wrangler r2 bucket create bm-posting-plans-<地域ID>`）。

### 地域ごとの反映状況（2026-12-15時点）

「動いているコード」はバージョン番号（`public/versions.json`。画面ではメニューの「バージョン情報」）で書く。
1.0 より前の版が動いている地域は、どの時点のコードかを書く。

| 地域 | 動いているコード | D1に適用済みのマイグレーション |
|---|---|---|
| 14205-fujisawa（藤沢） | 3.9＋緑区の追加＋記録時の丸の変更（2026-12-15にマージ前のブランチ〈claude/record-effect-popup〉をデプロイ。番号は上げていない。計画文書は旧PDF 3点をMarkdown化した第1版を投入済み） | 〜0012、0013・0014（取り消した編集ロック。未使用）、**0015**、**0016**、**0017**、**0018**（2026-12-03適用） |
| 14112-asahi（旭区・緑区） | 3.9＋緑区の追加＋記録時の丸の変更（2026-12-15にマージ前のブランチ〈claude/record-effect-popup〉をデプロイ。番号は上げていない。`regions/14112-asahi/add-14113.sql`は2026-12-14に適用済み。同じ名前のエリアの番号付けは未実施） | 〜0012、0013（取り消した編集ロック。未使用）、**0015**、**0017**・**0018**（2026-12-05適用） |
| staging（検証環境。大和市のデータ） | 4.0（2026-12-15にマージ前のブランチ〈claude/area-history〉をデプロイ。データは大和市のまま。計画文書は藤沢と同じ第1版を投入済み） | 〜0012、0013（取り消した編集ロック。未使用）、**0015**（0008〜0012・0015は2026-12-01適用）、**0017**（2026-12-02適用）、**0018**（2026-12-03適用）、**0019**（2026-12-15適用） |
| 14213-yamato / 14206-odawara / 14203-hiratsuka / 14117-aoba | 編集ロック取り消し時点（PR #37、ef60b04 と同内容） | 〜0012、0013（取り消した編集ロック。未使用）。**0015 は未適用** |

**3.0（ビラ管理）からは、デプロイ前に `migrations/0018_flyer_stock.sql` の適用が必要**（藤沢・stagingは2026-12-03、旭区は2026-12-05に適用済み）
（`npx wrangler d1 execute <DB名> --env <地域ID> --remote --file=migrations/0018_flyer_stock.sql`。新しいテーブルを作るだけで既存データは変更しない）。

**4.0（区画の履歴）からは、デプロイ前に `migrations/0019_assignee_log.sql` の適用が必要**（適用状況は下の表）
（`npx wrangler d1 execute <DB名> --env <地域ID> --remote --file=migrations/0019_assignee_log.sql`。新しいテーブルを作るだけで既存データは変更しない。
未適用のままデプロイすると、担当の設定と「変更して記録」がエラーになる）。

**各地域へデプロイする前の残作業（終わったら消すこと）**

| 地域 | 0015 の適用（必須） | 0017 の適用（必須。2.0〜） | 0018 の適用（必須。3.0〜） | 0019 の適用（必須。4.0〜） | 同じ名前のエリアの番号付け（issue#42。実施するかは増井が判断） |
|---|---|---|---|---|---|
| 14205-fujisawa（藤沢） | 済 | 済 | 済（2026-12-03） | 未 | 済 |
| 14213-yamato（大和） | 未 | 未 | 未 | 未 | 未（5グループ・20エリア・590区画） |
| 14112-asahi（旭区） | 済（2026-11-29） | 済（2026-12-05） | 済（2026-12-05） | 未 | 未（5グループ・10エリア・642区画） |
| 14117-aoba（青葉区） | 未 | 未 | 未 | 未 | 未（4グループ・10エリア・629区画） |
| 14206-odawara（小田原） | 未 | 未 | 未 | 未 | 未（1グループ・3エリア・144区画） |
| 14203-hiratsuka（平塚） | 未 | 未 | 未 | 未 | 対象なし |

番号付けを行う場合は、地域ごとに次の手順で行う（手順は下の「同じ名前のエリアの番号付け」参照）。
番号付けをしないままデプロイしても動作に問題はない（名前が今までどおり区別できないだけ）。
ただし、手順1でファイルを書き換えたら、手順2の適用と手順3のデプロイも続けて行うこと
（片方だけだと、地図の町丁目検索とポップアップ・一覧で名前が食い違う）。

1. `npm run disambiguate-town-names -- --region <地域ID> --apply` を実行し、境界データ・`areas.sql` 等の変更をコミットする
2. 表示されたマイグレーション本文を `migrations/` に次の番号で保存し、バックアップを取ってから `--remote` で適用する
   （複数地域をまとめて1ファイルにしてもよい。`chome_area_id` が一致しない地域では何も変わらない）
3. その地域へデプロイし、上の表を更新する

**藤沢以外の地域へ main をデプロイする前に、必ずその地域へ `migrations/0015_term_data_rev.sql` を適用すること。**
現在のコードは `term_data.rev` / `updated_by_name` を読み書きするため、未適用のままデプロイすると地図の
区画データ読み込み・配布記録・担当設定がすべてエラーになる（「画面同期と楽観的排他制御」参照）。
適用は列追加と索引作成のみで、適用後も旧コードはそのまま動く（適用からデプロイまでに間があっても問題ない）。

```bash
# 例: 大和市。事前に必ずバックアップを取る
npx wrangler d1 export bm-posting-db-14213-yamato --env 14213-yamato --remote --output=<バックアップ先>/14213-yamato_before_0015.sql
npx wrangler d1 execute bm-posting-db-14213-yamato --env 14213-yamato --remote --file=migrations/0015_term_data_rev.sql
npx wrangler deploy --env 14213-yamato
```

反映したら上の表を更新すること。0013・0014 は欠番扱いで、今後の地域では適用不要（`npm run new-region` も
0012 の次は 0015 を適用する）。

#### 同じ名前のエリアの番号付け（issue#42）

`migrations/0016_rename_duplicate_chome_areas.sql` は藤沢専用（同じ名前のエリアを `大庭（006）` のような
番号付きの名前にする。issue#42）。`areas.town` だけを変え、`term_data` 等は変更しない。境界データ側の名前は
コードと一緒に変わるので、適用とデプロイは続けて行う（順序はどちらが先でもよい）。適用前後の確認SQLは
マイグレーション冒頭のコメント参照。新しい地域では `npm run new-region` が生成する `chome_area_id.sql` に
同じ更新が含まれるため不要。他の地域（大和・旭・青葉・小田原にも同じ重複がある）へ反映する場合は、
`npm run disambiguate-town-names`（ドライラン）で一覧を確認したうえで `-- --region <地域ID> --apply` を実行し、
表示されたマイグレーション本文を新しい番号で保存して適用する。

```bash
npx wrangler d1 export bm-posting-db-14205-fujisawa --env 14205-fujisawa --remote --output=<バックアップ先>/14205-fujisawa_before_0016.sql
npx wrangler d1 execute bm-posting-db-14205-fujisawa --env 14205-fujisawa --remote --file=migrations/0016_rename_duplicate_chome_areas.sql
npx wrangler deploy --env 14205-fujisawa
```

### 再デプロイ・DB更新の手順

```bash
npx wrangler d1 execute bm-posting-db-<地域ID> --env <地域ID> --remote --file=<マイグレーション/シードファイル>
npx wrangler deploy --env <地域ID>
```

### 基本単位区への切替え（2026-08、旧・無名のデフォルト環境で実施した過去の記録）

丁目単位から基本単位区単位への格上げは境界データの`area_id`が全面的に入れ替わるため、
既存の`terms`/`term_data`/`activity_log`（当時は全てダミーデータだったため実施）を
リセットした。同様の全面データ入れ替えが必要になった場合の手順:

```bash
# 事前バックアップ（万一のロールバック用）
npx wrangler d1 export bm-posting-db --remote --output=backup_before_block_level.sql

# 1. スキーマ変更（列追加。既存データに影響なし）
npx wrangler d1 execute bm-posting-db --remote --file=migrations/0002_areas_block_level.sql
# 2. 既存データの全削除（活動履歴・ターム・地域マスタ。usersは対象外）
npx wrangler d1 execute bm-posting-db --remote --file=migrations/0002b_reset_term_and_area_data.sql
# 3. 新しい地域マスタを投入
npx wrangler d1 execute bm-posting-db --remote --file=seed/areas_yamato.sql

npx wrangler deploy   # public/data/boundary.geojson を新データに合わせてデプロイ
```

コードデプロイとDB入れ替え（手順2・3）は同時に行うこと（`boundary.geojson`とD1の`areas`が
食い違う時間帯を作らないため）。`--local`環境で一連の手順をリハーサルしてから本番に適用する。

### chome_area_id列の追加・バックフィル（issue#12対応、2026-08、旧・無名のデフォルト環境で実施した過去の記録）

`areas.chome_area_id`列の追加は、`area_id`自体を変更しない列追加＋既存行のUPDATEのみのため、
上記「基本単位区への切替え」のような全データ削除は不要。

```bash
# 事前バックアップ（万一のロールバック用）
npx wrangler d1 export bm-posting-db --remote --output=backup_before_chome_area_id.sql

# 1. スキーマ変更（列追加。既存データに影響なし）
npx wrangler d1 execute bm-posting-db --remote --file=migrations/0004_chome_area_id.sql
# 2. 実値バックフィル（areas.chome_area_idのみ更新。term_data/activity_logは無関係）
npx wrangler d1 execute bm-posting-db --remote --file=migrations/0005_backfill_chome_area_id_yamato.sql

# 3. コードデプロイ（バックフィル完了後に実施すること）
npx wrangler deploy
```

**手順1・2完了後に手順3を行うこと。** コードを先にデプロイすると、バックフィル未実施の区画は
`chome_area_id=''`のままになり、空文字同士が全区画で1エリア扱いになる（issue#12と同種、
より深刻な）事故につながる。`--local`環境で一連の手順をリハーサルしてから本番に適用する。

デプロイ後、下鶴間・深見・福田・上和田・下和田で修正前に設定されていた「エリア担当」は、
旧グルーピング単位のまま新しく分かれた各エリアに同じ担当者名が残る（データは壊れないが、
実態としては分割後の複数エリアに同じ担当が入ったままになる）。管理者が該当5町のエリア担当設定を
目視確認し、必要に応じて個別に設定し直すこと。

### polling_stationsテーブルの追加（issue#13対応、2026-08、旧・無名のデフォルト環境で実施した過去の記録）

新規テーブルの追加のみ（既存テーブルへの変更・データ移行なし）のため、`chome_area_id`列の
追加時のような順序制約はない。

```bash
npx wrangler d1 execute bm-posting-db --remote --file=migrations/0006_polling_stations.sql
npx wrangler deploy
```

### エリア担当のターム単位化（migrations/0012、2026-11-25〜26に全6地域で実施した記録）

`term_data`への列追加＋既存値のコピーのみ（データ削除なし）。**この列を読むコードを先にデプロイすると
壊れるため、必ずマイグレーション適用→デプロイの順に行う。**

```bash
npx wrangler d1 export bm-posting-db-<地域ID> --env <地域ID> --remote --output=<バックアップ先>.sql
npx wrangler d1 execute bm-posting-db-<地域ID> --env <地域ID> --remote --file=migrations/0012_term_area_manager.sql
npx wrangler deploy --env <地域ID>
```

### 新規環境の初回構築手順

新規地域（大和市の再構築を含む）の初回構築は、上記「複数地域の並行運用」の
`npm run new-region`が一気通貫で行う（D1作成・マイグレーション適用・地域マスタ投入・
管理者ユーザー作成・Secrets設定・デプロイ・任意で投票所データ投入）。手動でのコマンド列挙は
不要になったため、個別手順はスクリプトの対話プロンプトを参照。
