import type { LayoutServerLoad } from './$types';

export const prerender = false;

export const load: LayoutServerLoad = ({ locals }) => ({
	locale: locals.locale,
	theme: locals.theme,
	passkeyEnabled: locals.authOrigin !== null,
	signedIn: locals.passkeySession !== null
});
