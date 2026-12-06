export type Locale = 'en' | 'ja';
export type Theme = 'light' | 'dark';

export const localeCookie = 'trendivis-locale';
export const themeCookie = 'trendivis-theme';

export function isLocale(value: unknown): value is Locale {
	return value === 'en' || value === 'ja';
}

export function isTheme(value: unknown): value is Theme {
	return value === 'light' || value === 'dark';
}
