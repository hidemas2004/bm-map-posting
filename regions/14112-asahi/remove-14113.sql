-- add-14113.sql（横浜市緑区の追加）を取り消す。緑区の担当・実績・配布履歴も消える。旭区の行は変えない。旭区のDB専用。
-- 先に索引を作るのは、areas を1行消すたびに、外部キーの確認で term_data・activity_log の全行が読まれるため
-- （索引なしで検証環境から6,451区画を消したとき約4,046万行を読んだ。D1無料枠は全地域合計で1日500万行）。
CREATE INDEX tmp_term_data_area ON term_data (area_id);
CREATE INDEX tmp_activity_log_area ON activity_log (area_id);
DELETE FROM activity_log WHERE substr(area_id, 1, 5) = '14113';
DELETE FROM assignee_log WHERE substr(area_id, 1, 5) = '14113';
DELETE FROM term_data WHERE substr(area_id, 1, 5) = '14113';
DELETE FROM areas WHERE substr(area_id, 1, 5) = '14113';
DROP INDEX tmp_term_data_area;
DROP INDEX tmp_activity_log_area;
