import { handleLogin, renewSession, requireAdmin, requireAuth, type AuthEnv } from './auth';
import { createUser, deleteUser, exportUsersCsv, importUsers, listActiveUsers, listUsers, updateUser, type UsersEnv } from './users';
import { exportAreasCsv, importAreas, listAreas, listAreasWithCurrentTerm, type AreasEnv } from './areas';
import { createNewTerm, getTermData, getTermDataChanges, listTerms, type TermsEnv } from './terms';
import { recordDistribution, setAreaManager, setAssignee, type RecordsEnv } from './records';
import { exportActivityLogCsv, listActivityLog, listAreaHistory, type ActivityLogEnv } from './activity_log';
import { deleteTerm, type ResetEnv } from './reset';
import { importPollingStations, listPollingStations, type PollingStationsEnv } from './polling_stations';
import { createComment, deleteComment, listComments, updateComment, type CommentsEnv } from './comments';
import { queryTracks, startTrack, stopTrack, submitTrackPoints, type GpsTracksEnv } from './gps_tracks';
import {
	createWarehouse,
	deleteWarehouse,
	listTransactions,
	listWarehouses,
	recordTransaction,
	updateWarehouse,
	type FlyersEnv,
} from './flyers';
import { getAssigneeDaily, getAssigneeSummary, type AssigneeSummaryEnv } from './assignee_summary';
import { buildConfigResponse, type ConfigEnv } from './config';
import {
	createPlanFileLink,
	getPlan,
	getPlanFile,
	getRevision,
	listRevisions,
	savePlan,
	servePlanFile,
	uploadPlanFile,
	type PlansEnv,
} from './plans';
import { errorResponse } from './errors';
import { buildManifest, serveShortcutPage, SHORTCUT_PAGES, type ShortcutEnv } from './shortcut';

export interface Env
	extends AuthEnv,
		UsersEnv,
		AreasEnv,
		TermsEnv,
		RecordsEnv,
		ActivityLogEnv,
		ResetEnv,
		PollingStationsEnv,
		CommentsEnv,
		GpsTracksEnv,
		AssigneeSummaryEnv,
		FlyersEnv,
		PlansEnv,
		ConfigEnv,
		ShortcutEnv {}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		// 捕捉されなかった例外（D1の上限超過など）も、画面に表示できるJSONのエラーで返す（worker/errors.ts）
		try {
			// 利用のたびにログインの有効期限を延ばす（worker/auth.ts）。新しいトークンは画面側が保存する（public/session.js）
			const isApi = new URL(request.url).pathname.startsWith('/api/');
			const renewed = isApi ? await renewSession(request, env) : null;
			if (renewed === 'revoked') {
				return Response.json({ error: '認証が必要です' }, { status: 401 });
			}
			const response = await handle(request, env);
			if (renewed) response.headers.set('X-Session-Token', renewed);
			return response;
		} catch (e) {
			return errorResponse(e);
		}
	},
};

async function handle(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === '/config.js') {
			return new Response(buildConfigResponse(env), {
				headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' },
			});
		}

		if (url.pathname === '/manifest.webmanifest') {
			return buildManifest(env);
		}
		if (SHORTCUT_PAGES.includes(url.pathname) && request.method === 'GET') {
			return serveShortcutPage(request, env);
		}

		if (url.pathname === '/api/login' && request.method === 'POST') {
			return handleLogin(request, env);
		}
		// 計画文書の添付ファイルの参照（署名付きURLで確認するため、/api/ の認証の外に置く。worker/plans.ts）
		const planFileMatch = url.pathname.match(/^\/plans\/file\/([^/]+)$/);
		if (planFileMatch && request.method === 'GET') {
			return servePlanFile(env, planFileMatch[1], url);
		}
		if (url.pathname === '/api/users/active' && request.method === 'GET') {
			return listActiveUsers(env);
		}
		if (url.pathname === '/api/areas/import' && request.method === 'POST') {
			// セッション認証ではなく AREAS_IMPORT_TOKEN による専用トークン認証（importAreas内で検証）
			return importAreas(request, env);
		}

		// /api/ 配下はここから下すべて認証必須
		if (url.pathname.startsWith('/api/')) {
			const user = await requireAuth(request, env);
			if (!user) {
				return Response.json({ error: '認証が必要です' }, { status: 401 });
			}

			if (url.pathname === '/api/areas' && request.method === 'GET') {
				return listAreas(env);
			}
			if (url.pathname === '/api/areas/with-terms' && request.method === 'GET') {
				return listAreasWithCurrentTerm(env);
			}
			if (url.pathname === '/api/areas/export' && request.method === 'GET') {
				return exportAreasCsv(env);
			}
			if (url.pathname === '/api/activity-log' && request.method === 'GET') {
				return listActivityLog(env, url.searchParams.get('term_id'));
			}
			if (url.pathname === '/api/activity-log/export' && request.method === 'GET') {
				return exportActivityLogCsv(env, url.searchParams.get('term_id'));
			}
			if (url.pathname === '/api/area-history' && request.method === 'GET') {
				const termId = url.searchParams.get('term_id');
				const areaId = url.searchParams.get('area_id');
				if (!termId || !areaId) {
					return Response.json({ error: 'term_id, area_id を指定してください' }, { status: 400 });
				}
				return listAreaHistory(env, termId, areaId);
			}
			if (url.pathname === '/api/assignee-summary' && request.method === 'GET') {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				return getAssigneeSummary(env, url);
			}
			if (url.pathname === '/api/assignee-summary/daily' && request.method === 'GET') {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				return getAssigneeDaily(env, url);
			}
			// 計画文書（worker/plans.ts）。閲覧・変更履歴は全員、保存とファイルのアップロードは管理者のみ
			if (url.pathname === '/api/plan' && request.method === 'GET') {
				return getPlan(env);
			}
			if (url.pathname === '/api/plan' && request.method === 'PUT') {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				return savePlan(request, env, admin);
			}
			if (url.pathname === '/api/plan/revisions' && request.method === 'GET') {
				return listRevisions(env);
			}
			const planRevisionMatch = url.pathname.match(/^\/api\/plan\/revisions\/(\d+)$/);
			if (planRevisionMatch && request.method === 'GET') {
				return getRevision(env, planRevisionMatch[1]);
			}
			if (url.pathname === '/api/plan/files' && request.method === 'POST') {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				return uploadPlanFile(request, env, url, admin);
			}
			const planFileLinkMatch = url.pathname.match(/^\/api\/plan\/files\/([^/]+)\/link$/);
			if (planFileLinkMatch && request.method === 'POST') {
				return createPlanFileLink(env, planFileLinkMatch[1]);
			}
			const planFileGetMatch = url.pathname.match(/^\/api\/plan\/files\/([^/]+)$/);
			if (planFileGetMatch && request.method === 'GET') {
				return getPlanFile(env, planFileGetMatch[1]);
			}
			if (url.pathname === '/api/terms' && request.method === 'GET') {
				return listTerms(env);
			}
			if (url.pathname === '/api/term-data' && request.method === 'GET') {
				const termId = url.searchParams.get('term_id');
				if (!termId) {
					return Response.json({ error: 'term_id を指定してください' }, { status: 400 });
				}
				return getTermData(env, termId);
			}
			if (url.pathname === '/api/term-data/changes' && request.method === 'GET') {
				const termId = url.searchParams.get('term_id');
				const since = Number(url.searchParams.get('since') ?? '');
				if (!termId || !Number.isInteger(since) || since < 0) {
					return Response.json({ error: 'term_id, since を指定してください' }, { status: 400 });
				}
				return getTermDataChanges(env, termId, since);
			}
			if (url.pathname === '/api/term/new' && request.method === 'POST') {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				const body = await request
					.json<{ term_name?: string; inherit_from_term_id?: number | null }>()
					.catch(() => ({}) as { term_name?: string; inherit_from_term_id?: number | null });
				return createNewTerm(env, String(body.term_name ?? ''), body.inherit_from_term_id);
			}
			if (url.pathname === '/api/users' && request.method === 'GET') {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				return listUsers(env);
			}
			if (url.pathname === '/api/users/export' && request.method === 'GET') {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				return exportUsersCsv(env);
			}
			if (url.pathname === '/api/users/import' && request.method === 'POST') {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				return importUsers(request, env);
			}
			// ユーザーの明細単位の追加・修正・削除（管理者のみ）。/api/users/export 等のGETは上で処理済み
			const userIdMatch = url.pathname.match(/^\/api\/users\/([^/]+)$/);
			if ((url.pathname === '/api/users' && request.method === 'POST') || (userIdMatch && ['PUT', 'DELETE'].includes(request.method))) {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				if (!userIdMatch) return createUser(request, env);
				let targetId: string;
				try {
					targetId = decodeURIComponent(userIdMatch[1]);
				} catch {
					return Response.json({ error: 'ユーザーの指定が不正です' }, { status: 400 });
				}
				if (request.method === 'PUT') return updateUser(request, env, admin, targetId);
				return deleteUser(env, admin, targetId);
			}
			if (url.pathname === '/api/polling-stations' && request.method === 'GET') {
				return listPollingStations(env);
			}
			if (url.pathname === '/api/polling-stations/import' && request.method === 'POST') {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				return importPollingStations(request, env);
			}
			// 地図コメント機能（issue#24）。/api/comments/:id のみパスパラメータが必要なため、
			// この router で唯一正規表現マッチを使う。
			const commentIdMatch = url.pathname.match(/^\/api\/comments\/(\d+)$/);
			if (url.pathname === '/api/comments' && request.method === 'GET') {
				return listComments(env);
			}
			if (url.pathname === '/api/comments' && request.method === 'POST') {
				return createComment(request, env, user);
			}
			if (commentIdMatch && request.method === 'PUT') {
				return updateComment(request, env, user, commentIdMatch[1]);
			}
			if (commentIdMatch && request.method === 'DELETE') {
				return deleteComment(env, commentIdMatch[1]);
			}
			// ビラ管理（worker/flyers.ts）。一覧・入出庫の記録・履歴は全員、倉庫の追加・修正・削除は管理者のみ
			const warehouseMatch = url.pathname.match(/^\/api\/flyer-warehouses\/(\d+)$/);
			const warehouseTxMatch = url.pathname.match(/^\/api\/flyer-warehouses\/(\d+)\/transactions$/);
			if (url.pathname === '/api/flyer-warehouses' && request.method === 'GET') {
				return listWarehouses(env);
			}
			if (warehouseTxMatch && request.method === 'GET') {
				return listTransactions(env, warehouseTxMatch[1]);
			}
			if (warehouseTxMatch && request.method === 'POST') {
				return recordTransaction(request, env, user, warehouseTxMatch[1]);
			}
			if ((url.pathname === '/api/flyer-warehouses' && request.method === 'POST') || (warehouseMatch && ['PUT', 'DELETE'].includes(request.method))) {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				if (!warehouseMatch) return createWarehouse(request, env, admin);
				if (request.method === 'PUT') return updateWarehouse(request, env, admin, warehouseMatch[1]);
				return deleteWarehouse(env, admin, warehouseMatch[1]);
			}
			if (url.pathname === '/api/record' && request.method === 'POST') {
				return recordDistribution(request, env, user);
			}
			// GPS移動軌跡機能。/api/gps-tracks/:track_id/points と /:track_id/stop の
			// パスパラメータ抽出のみ、/api/comments/:id と同様に正規表現マッチを使う。
			const trackPointsMatch = url.pathname.match(/^\/api\/gps-tracks\/(\d+)\/points$/);
			const trackStopMatch = url.pathname.match(/^\/api\/gps-tracks\/(\d+)\/stop$/);
			if (url.pathname === '/api/gps-tracks/start' && request.method === 'POST') {
				return startTrack(env, user);
			}
			if (trackPointsMatch && request.method === 'POST') {
				return submitTrackPoints(request, env, user, trackPointsMatch[1]);
			}
			if (trackStopMatch && request.method === 'POST') {
				return stopTrack(env, user, trackStopMatch[1]);
			}
			if (url.pathname === '/api/gps-tracks' && request.method === 'GET') {
				return queryTracks(env, user, url);
			}
			if (url.pathname === '/api/assignee' && request.method === 'POST') {
				return setAssignee(request, env, user);
			}
			if (url.pathname === '/api/area-manager' && request.method === 'POST') {
				return setAreaManager(request, env, user);
			}
			if (url.pathname === '/api/term/delete' && request.method === 'POST') {
				const admin = await requireAdmin(request, env);
				if (!admin) {
					return Response.json({ error: '管理者権限が必要です' }, { status: 403 });
				}
				const body = await request.json<{ term_id?: number }>().catch(() => ({}) as { term_id?: number });
				if (!body.term_id) {
					return Response.json({ error: 'term_id を指定してください' }, { status: 400 });
				}
				return deleteTerm(env, String(body.term_id));
			}

			return Response.json({ error: 'Not Found' }, { status: 404 });
		}

		return env.ASSETS.fetch(request);
}
