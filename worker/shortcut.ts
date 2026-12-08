/**
 * ホーム画面に追加したとき（ショートカット）の名前とアイコン。名前は地域ごとに「藤沢」「旭」などにする。
 * Androidはマニフェスト、iPhoneは <meta name="apple-mobile-web-app-title">、それ以外は <title> を使うので、3つとも揃える。
 * アイコンは全地域共通（元絵は public/icons/icon.svg。作り直し方はREADME）。
 */

export interface ShortcutEnv {
	REGION_DISPLAY_NAME: string;
	/** 地域名から作る名前を使わない場合の指定（検証環境の「検証」） */
	SHORTCUT_NAME?: string;
	ASSETS: { fetch(request: Request): Promise<Response> };
}

/** 「横浜市旭区」→「旭」、「藤沢市」→「藤沢」 */
function shortcutName(env: ShortcutEnv): string {
	if (env.SHORTCUT_NAME) return env.SHORTCUT_NAME;
	return env.REGION_DISPLAY_NAME.replace(/^.+市(?=.+区$)/, '').replace(/(?<=.)[市区町村]$/, '');
}

export function buildManifest(env: ShortcutEnv): Response {
	const name = shortcutName(env);
	const manifest = {
		name,
		short_name: name,
		start_url: '/',
		// 今までのショートカットと同じく、ふつうのブラウザの画面で開く
		display: 'browser',
		background_color: '#2563eb',
		icons: [
			{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
			{ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
			{ src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
		],
	};
	return new Response(JSON.stringify(manifest), {
		headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-cache' },
	});
}

/** 名前を地域名に置き換えて返すページ（ホーム画面に追加する画面） */
export const SHORTCUT_PAGES = ['/', '/login'];

export async function serveShortcutPage(request: Request, env: ShortcutEnv): Promise<Response> {
	// 元のHTMLが同じでも地域名の設定が変わることがあるので、ETagによる再利用（304）はしない
	const headers = new Headers(request.headers);
	headers.delete('If-None-Match');
	headers.delete('If-Modified-Since');
	const asset = await env.ASSETS.fetch(new Request(request, { headers }));
	const response = new Response(asset.body, asset);
	response.headers.delete('ETag');

	const name = shortcutName(env);
	return new HTMLRewriter()
		.on('title', {
			element(el) {
				el.setInnerContent(name);
			},
		})
		.on('meta[name="apple-mobile-web-app-title"]', {
			element(el) {
				el.setAttribute('content', name);
			},
		})
		.transform(response);
}
