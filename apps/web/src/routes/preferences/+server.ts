import { redirect, error } from '@sveltejs/kit';
import { isLocale, isTheme, localeCookie, themeCookie } from '$lib/server/preferences.ts';
import type { RequestHandler } from './$types';

function localPath(candidate: FormDataEntryValue | string | null, current: URL): string | null {
	if (typeof candidate !== 'string') return null;
	try {
		const target = new URL(candidate, current);
		if (
			target.origin !== current.origin ||
			!target.pathname.startsWith('/') ||
			target.pathname.startsWith('//')
		) {
			return null;
		}
		return target.pathname + target.search + target.hash;
	} catch {
		return null;
	}
}

export const POST: RequestHandler = async ({ request, cookies, url }) => {
	const data = await request.formData();
	const locale = data.get('locale');
	const theme = data.get('theme');
	if ((locale !== null && !isLocale(locale)) || (theme !== null && !isTheme(theme))) {
		error(400, 'Invalid display preference');
	}
	const options = {
		path: '/',
		sameSite: 'lax',
		httpOnly: true,
		secure: url.protocol === 'https:',
		maxAge: 60 * 60 * 24 * 365
	} as const;
	if (isLocale(locale)) cookies.set(localeCookie, locale, options);
	if (isTheme(theme)) cookies.set(themeCookie, theme, options);
	redirect(
		303,
		localPath(data.get('returnTo'), url) ?? localPath(request.headers.get('referer'), url) ?? '/'
	);
};
