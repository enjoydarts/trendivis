const calendarUrl = 'https://www.nyse.com/trade/hours-calendars';
const responseLimit = 1_000_000;
const requestTimeoutMs = 15_000;
const months = new Map(
	[
		'January',
		'February',
		'March',
		'April',
		'May',
		'June',
		'July',
		'August',
		'September',
		'October',
		'November',
		'December'
	].map((name, index) => [name, index + 1])
);

export type NyseCalendarYear = {
	holidays: string[];
	earlyCloses: Record<string, string>;
};

function decodeHtml(value: string) {
	return value
		.replace(/&nbsp;|&#160;|&#xA0;/gi, ' ')
		.replace(/&amp;/gi, '&')
		.replace(/&apos;|&#39;|&#x27;/gi, "'")
		.replace(/&quot;|&#34;/gi, '"')
		.replace(/&ndash;|&#8211;|&#x2013;/gi, '–')
		.replace(/&mdash;|&#8212;|&#x2014;/gi, '—')
		.replace(/&#(\d+);/g, (_, decimal: string) => String.fromCodePoint(Number(decimal)))
		.replace(/&#x([\da-f]+);/gi, (_, hexadecimal: string) =>
			String.fromCodePoint(Number.parseInt(hexadecimal, 16))
		);
}

function plainText(value: string) {
	return decodeHtml(
		value
			.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
			.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
			.replace(/<[^>]+>/g, ' ')
	)
		.replace(/[’‘]/g, "'")
		.replace(/\s+/g, ' ')
		.trim();
}

function cells(row: string) {
	return [...row.matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)].map((match) =>
		plainText(match[1] ?? '')
	);
}

function dateForYear(value: string, year: number): string | null {
	const weekday = /\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i.exec(
		value
	)?.[1];
	const match =
		/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\b/i.exec(
			value
		);
	if (!match) return null;
	const month = months.get(`${match[1]![0]!.toUpperCase()}${match[1]!.slice(1).toLowerCase()}`);
	const day = Number(match[2]);
	if (!month || day < 1 || day > 31) return null;
	const date = new Date(Date.UTC(year, month - 1, day));
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	)
		return null;
	if (
		weekday &&
		new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' })
			.format(date)
			.toLowerCase() !== weekday.toLowerCase()
	)
		return null;
	return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function holidayDates(html: string, year: number): string[] {
	const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)].map((table) =>
		[...(table[1] ?? '').matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((match) =>
			cells(match[1] ?? '')
		)
	);
	const rows = tables.find((table) =>
		table.some(
			(row) =>
				row[0]
					?.replace(/\s*\d+$/, '')
					.trim()
					.toLowerCase() === 'holiday' && row.includes(String(year))
		)
	);
	if (!rows) throw new Error(`NYSE calendar does not include ${year}`);
	const headerIndex = rows.findIndex(
		(row) =>
			row[0]
				?.replace(/\s*\d+$/, '')
				.trim()
				.toLowerCase() === 'holiday' && row.includes(String(year))
	);
	const yearIndex = rows[headerIndex]!.indexOf(String(year));
	const dates = new Set<string>();
	for (const row of rows.slice(headerIndex + 1)) {
		if (row.length <= yearIndex || !row[0] || row[0].toLowerCase().includes('trading hours'))
			continue;
		const value = row[yearIndex]!.replace(/[\u00a0\s]/g, '');
		if (!value || /^[-–—]\d*\*?$/.test(value)) continue;
		const date = dateForYear(row[yearIndex]!, year);
		if (!date) throw new Error(`NYSE calendar has an invalid holiday date for ${year}`);
		dates.add(date);
	}
	const result = [...dates].sort();
	if (result.length < 9 || result.length > 11)
		throw new Error(`NYSE calendar has an unexpected number of ${year} holidays`);
	const newYear = rows
		.slice(headerIndex + 1)
		.find((row) => row[0]?.toLowerCase().startsWith("new year's day"));
	if (!newYear || newYear.length <= yearIndex)
		throw new Error(`NYSE calendar is missing New Year's Day for ${year}`);
	const newYearDate = newYear[yearIndex]!.replace(/[\u00a0\s]/g, '');
	if (result.length === 9 && !/^—\d*$/.test(newYearDate) && newYearDate !== '–')
		throw new Error(`NYSE calendar is missing a holiday for ${year}`);
	return result;
}

function earlyCloseDates(html: string, year: number): Record<string, string> {
	const text = plainText(html);
	const result: Record<string, string> = {};
	const notices = /close early at\s+(\d{1,2}):(\d{2})\s*p\.m\.\s*(?:\([^)]*\)\s*)?on\s+([^.!?]+)/gi;
	for (const notice of text.matchAll(notices)) {
		const hour = Number(notice[1]);
		const minute = Number(notice[2]);
		if (hour < 1 || hour > 12 || minute > 59) continue;
		const localTime = `${String(hour === 12 ? 12 : hour + 12).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
		const datePattern =
			/(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)?\s*,?\s*(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:,\s*(\d{4}))?/gi;
		let inheritedYear = year;
		for (const dateMatch of (notice[3] ?? '').matchAll(datePattern)) {
			if (dateMatch[3]) inheritedYear = Number(dateMatch[3]);
			const date = dateForYear(dateMatch[0], inheritedYear);
			if (!date) throw new Error(`NYSE calendar has an invalid early close date for ${year}`);
			if (inheritedYear === year) result[date] = localTime;
		}
	}
	const dates = Object.keys(result).sort();
	if (dates.length < 1 || dates.length > 4)
		throw new Error(`NYSE calendar has an unexpected number of ${year} early closes`);
	return Object.fromEntries(dates.map((date) => [date, result[date]!]));
}

async function readBoundedText(response: Response): Promise<string> {
	if (!response.body) throw new Error('NYSE calendar response has no body');
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		size += value.byteLength;
		if (size > responseLimit) {
			await reader.cancel();
			throw new Error('NYSE calendar response is too large');
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

/** Fetch NYSE's published holiday and early-close calendar for one year. */
export async function fetchNyseCalendarYear(
	year: number,
	request: typeof fetch = fetch
): Promise<{ holidays: string[]; earlyCloses: Record<string, string> }> {
	if (!Number.isInteger(year) || year < 2000 || year > 2100)
		throw new Error('Invalid NYSE calendar year');
	const response = await request(calendarUrl, {
		headers: { accept: 'text/html' },
		signal: AbortSignal.timeout(requestTimeoutMs)
	});
	if (!response.ok) throw new Error(`NYSE calendar request failed (${response.status})`);
	if (!response.headers.get('content-type')?.toLowerCase().includes('text/html'))
		throw new Error('NYSE calendar response is not HTML');
	const html = await readBoundedText(response);
	if (!/Holidays\s*&\s*Trading Hours/i.test(plainText(html)))
		throw new Error('NYSE calendar page could not be identified');
	const holidays = holidayDates(html, year);
	const earlyCloses = earlyCloseDates(html, year);
	if (holidays.some((date) => date in earlyCloses))
		throw new Error('NYSE calendar marks a date as both a holiday and early close');
	return { holidays, earlyCloses };
}
