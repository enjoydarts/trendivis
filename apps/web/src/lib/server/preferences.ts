export type Locale = 'en' | 'ja';
export type Theme = 'light' | 'dark';

export const localeCookie = 'trendivis-locale';
export const themeCookie = 'trendivis-theme';

export function isLocale(value: unknown): value is Locale {
	return value === 'en' || value === 'ja';
}

/**
 * The research experience is Japanese-first. Keep the legacy workspace's
 * historical English default, while honoring an explicitly saved preference.
 */
export function preferredLocale(value: unknown, insightsMode?: string): Locale {
	if (isLocale(value)) return value;
	return insightsMode === 'private' || insightsMode === 'demo' ? 'ja' : 'en';
}

export function isTheme(value: unknown): value is Theme {
	return value === 'light' || value === 'dark';
}
