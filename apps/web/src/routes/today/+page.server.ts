import { insightsMarketStatus } from '$lib/server/insights/market-status.ts';
import { listReady } from '$lib/server/insights/renewal-observations.ts';
import { renewalBrief, renewalEnabled } from '$lib/server/insights/renewal-store.ts';
import {
	InsightsError,
	insightsContext,
	insightsToday,
	loadCompanySnapshot,
	marketSummary,
	markSavedSeen,
	snapshotFor,
	toPageResult
} from '$lib/server/insights/service.ts';
import { fail, type RequestEvent } from '@sveltejs/kit';
import { isProviderSession } from '@trendivis/providers';
import {
	buildUsInsightsSnapshot,
	UsInsightsImportError
} from '$lib/server/insights/us-snapshot.ts';
import {
	readJpInsightsSnapshot,
	JpInsightsArchiveError
} from '$lib/server/insights/jp-snapshot.ts';
import { readUsLive } from '$lib/server/insights/us-live.ts';
import { UsUniverseStore } from '$lib/server/insights/us-universe-store.ts';
import { UsBulkHistoryStore } from '$lib/server/insights/us-bulk-history-store.ts';
import { JQuantsBackfillStore } from '$lib/server/market-jquants-backfill-store.ts';
import { readExchangeCalendarYears } from '$lib/server/market-calendar-years.ts';
import { scheduledScanDate } from '$lib/server/market-scan-schedule.ts';
import { availableInsightGoals } from '$lib/server/insights/goal-availability.ts';
import type { Actions, PageServerLoad } from './$types';

const maxCaptureBytes = 8 * 1024 * 1024;

function context(event: RequestEvent) {
	return insightsContext({
		db: event.platform?.env.DB,
		history: event.platform?.env.HISTORY,
		insightsMode: event.platform?.env.INSIGHTS_MODE,
		authOrigin: event.locals.authOrigin,
		passkeySession: event.locals.passkeySession
	});
}

function publicationContext(event: RequestEvent) {
	const service = context(event);
	if (service.mode !== 'private' || !service.store || !event.platform?.env.HISTORY) {
		throw new InsightsError(404, 'insights_unavailable', '所有者向けの取り込み機能です。');
	}
	return { db: service.db, history: event.platform.env.HISTORY, store: service.store };
}

async function readCapture(event: RequestEvent) {
	const { request } = event;
	const type = request.headers.get('content-type');
	if (!type?.startsWith('multipart/form-data;') || !request.body)
		throw new InsightsError(415, 'invalid_capture_type', 'JSON ファイルを選択してください。');
	let bytes = 0;
	const limited = request.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				bytes += chunk.byteLength;
				if (bytes > maxCaptureBytes + 65_536)
					throw new InsightsError(
						413,
						'capture_too_large',
						'8 MiB 以下のファイルを選択してください。'
					);
				controller.enqueue(chunk);
			}
		})
	);
	const form = await new Response(limited, { headers: { 'content-type': type } }).formData();
	const file = form.get('capture');
	if (!file || typeof file === 'string' || !file.size)
		throw new InsightsError(400, 'invalid_capture', 'JSON ファイルを選択してください。');
	if (file.size > maxCaptureBytes)
		throw new InsightsError(413, 'capture_too_large', '8 MiB 以下のファイルを選択してください。');
	try {
		return JSON.parse(await file.text()) as unknown;
	} catch {
		throw new InsightsError(400, 'invalid_capture', 'JSON ファイルの形式を確認してください。');
	}
}

export const load: PageServerLoad = async (event) => {
	event.depends('app:market-coverage');
	const service = context(event);
	const calendarYears =
		service.mode === 'private' ? await readExchangeCalendarYears(service.db) : undefined;
	const renewalHome = renewalEnabled(event.platform?.env);
	const summary = renewalHome
		? {
				snapshots: await Promise.all(
					(['JP', 'US'] as const).map((market) => marketSummary(service, market, calendarYears))
				),
				focus: []
			}
		: await insightsToday(service, calendarYears);
	const requestedMarket = event.url.searchParams.get('market');
	if (requestedMarket === 'JP' || requestedMarket === 'US' || requestedMarket === 'ALL') {
		event.cookies.set('insights-market', requestedMarket, {
			path: '/today',
			maxAge: 60 * 60 * 24 * 365,
			httpOnly: true,
			sameSite: 'lax',
			secure: event.url.protocol === 'https:'
		});
	}
	const market = requestedMarket ?? event.cookies.get('insights-market');
	const env = event.platform?.env;
	const usLiveEnabled =
		market !== 'JP' &&
		env?.INSIGHTS_EODHD_MODE === 'bulk' &&
		env?.INSIGHTS_US_LIVE_MODE === 'enabled';
	const usTarget = scheduledScanDate('US', Date.now(), calendarYears);
	let usUniverse = null;
	let usDaily = null;
	let usHistory = null;
	let jpHistory = null;
	let jpDaily = null;
	let usLive = null;
	if (service.mode === 'private' && service.store && env?.HISTORY) {
		const archive = new UsUniverseStore(service.db, env.HISTORY);
		const bulkHistory = new UsBulkHistoryStore(service.db);
		const [us, recentJp, live, dailyJp, dailyUs, recentUs] = await Promise.all([
			market === 'JP'
				? null
				: archive
						.getOldestActiveSession()
						.catch(() => null)
						.then((pending) => {
							const session = pending ?? usTarget;
							return session ? archive.getJob(session).catch(() => null) : null;
						}),
			market === 'US'
				? null
				: new JQuantsBackfillStore(service.db).currentProgress('live').catch(() => null),
			usLiveEnabled ? readUsLive(service.db, env.HISTORY).catch(() => null) : null,
			market === 'US'
				? null
				: service.db
						.prepare(
							`SELECT MIN(session_date) AS "from", MAX(session_date) AS "to", COUNT(*) AS completed
							 FROM market_jquants_completed_scans`
						)
						.first<{ from: string | null; to: string | null; completed: number }>()
						.catch(() => null),
			market === 'JP' ? null : bulkHistory.dailyCoverage().catch(() => null),
			market === 'JP' ? null : bulkHistory.currentProgress(calendarYears).catch(() => null)
		]);
		usLive = live;
		usDaily = dailyUs;
		usHistory = recentUs;
		jpDaily =
			dailyJp?.from && dailyJp.to
				? { from: dailyJp.from, to: dailyJp.to, completed: dailyJp.completed }
				: null;
		usUniverse = us;
		jpHistory = recentJp
			? {
					status: recentJp.status,
					completed: recentJp.cursor,
					total: recentJp.sessionCount,
					from: recentJp.from,
					to: recentJp.to
				}
			: null;
	}
	const selected = market === 'JP' || market === 'US' || market === 'ALL' ? market : 'ALL';
	const visibleMarkets =
		selected === 'ALL'
			? summary.snapshots
			: summary.snapshots.filter((item) => item.market === selected);
	const availableGoals = Promise.all(
		(renewalHome ? [] : visibleMarkets)
			.filter(({ id }) => id !== null)
			.map(({ market, id }) => snapshotFor(service, market, id ?? undefined).catch(() => null))
	).then((snapshots) =>
		availableInsightGoals(
			snapshots.filter((snapshot) => snapshot !== null),
			selected === 'US'
		)
	);
	const focus = await Promise.all(
		summary.focus
			.filter((item) => selected === 'ALL' || item.market === selected)
			.slice(0, 3)
			.map(async (item) => {
				const result = {
					...item,
					...toPageResult(item.market, { id: item.snapshotId }, item, true)
				};
				try {
					const catalog = await snapshotFor(service, item.market, item.snapshotId);
					if (!catalog) return result;
					const archived = await loadCompanySnapshot(service, catalog, item.company.id);
					const chart = archived.companies[0]?.chart;
					return chart
						? {
								...result,
								company: {
									...result.company,
									chart: chart.map(({ date, close }) => ({ session: date, close }))
								}
							}
						: result;
				} catch {
					return result;
				}
			})
	);
	const renewal = renewalHome
		? await Promise.all([
				renewalBrief(service, selected),
				listReady(service.db, service.owner, service.mode)
			])
				.then(([brief, ready]) => ({
					...brief,
					ready,
					markets: brief.markets.map((edition) => {
						const state =
							service.mode === 'demo'
								? null
								: insightsMarketStatus(edition.market, edition.session, Date.now(), calendarYears);
						return {
							...edition,
							state: state?.sessionState,
							expectedSession: state?.expectedSession
						};
					})
				}))
				.catch(() => ({
					markets: [],
					savedCount: 0,
					unjudgedCount: 0,
					unreadCount: 0,
					saved: [],
					examples: [],
					ready: []
				}))
		: null;
	return {
		renewal,
		mode: service.mode,
		usBulkEnabled: event.platform?.env.INSIGHTS_EODHD_MODE === 'bulk',
		usLiveEnabled,
		usLive,
		usUniverse,
		usDaily,
		usHistory,
		jpHistory,
		jpDaily,
		market: selected,
		asOf:
			visibleMarkets
				.flatMap(({ session }) => session ?? [])
				.sort()
				.at(-1) ?? null,
		updatedAt:
			visibleMarkets
				.flatMap(({ cutoff }) => cutoff ?? [])
				.sort()
				.at(-1) ?? null,
		markets: visibleMarkets,
		availableGoals,
		focus
	};
};

export const actions = {
	refreshUs: async (event) => {
		try {
			const { db, history, store } = publicationContext(event);
			const session = scheduledScanDate('US', Date.now(), await readExchangeCalendarYears(db));
			if (!session)
				return fail(409, { published: false, message: '対象の米国取引日がまだありません。' });
			const latest = await store.getLatestSummary('US');
			if (latest?.scope === 'full' && latest.session >= session) return { alreadyCurrent: true };
			const queue = event.platform?.env.US_INSIGHTS;
			if (!queue)
				return fail(503, { published: false, message: '米国株の収集Workerを起動してください。' });
			const archive = new UsUniverseStore(db, history);
			const pending = await archive.getOldestActiveJob();
			if (pending?.status === 'failed') await archive.retryFailed(pending.session);
			await queue.send({ session: pending?.session ?? session });
			return { queued: true };
		} catch (cause) {
			if (cause instanceof InsightsError)
				return fail(cause.status, { published: false, message: cause.message });
			return fail(503, {
				published: false,
				message: '米国株の収集を開始できませんでした。'
			});
		}
	},
	publishJp: async (event) => {
		try {
			const { db, history, store } = publicationContext(event);
			const session = (await event.request.formData()).get('session');
			if (!isProviderSession(session))
				return fail(400, { published: false, message: '対象の取引日を指定してください。' });
			const calendarYears = await readExchangeCalendarYears(db);
			const snapshot = await readJpInsightsSnapshot(db, history, session, { calendarYears });
			const { isLatest } = await store.publish(snapshot, calendarYears);
			return { published: true, market: 'JP' as const, isLatest };
		} catch (cause) {
			if (cause instanceof InsightsError)
				return fail(cause.status, { published: false, message: cause.message });
			if (cause instanceof JpInsightsArchiveError)
				return fail(409, { published: false, message: cause.message });
			return fail(503, { published: false, message: '日本の集計版を保存できませんでした。' });
		}
	},
	publishUs: async (event) => {
		try {
			const { store, db } = publicationContext(event);
			const calendarYears = await readExchangeCalendarYears(db);
			const snapshot = await buildUsInsightsSnapshot(await readCapture(event), Date.now(), {
				calendarYears
			});
			const { isLatest } = await store.publish(snapshot, calendarYears);
			return { published: true, market: 'US' as const, isLatest };
		} catch (cause) {
			if (cause instanceof InsightsError)
				return fail(cause.status, { published: false, message: cause.message });
			if (cause instanceof UsInsightsImportError)
				return fail(400, { published: false, message: cause.message });
			return fail(503, { published: false, message: '米国の集計版を保存できませんでした。' });
		}
	},
	seen: async (event) => {
		const form = await event.request.formData();
		try {
			const service = context(event);
			await markSavedSeen(service, {
				market: String(form.get('market') ?? ''),
				instrumentId: String(form.get('instrumentId') ?? ''),
				snapshotId: String(form.get('snapshotId') ?? '')
			});
			return { seen: true };
		} catch (error) {
			if (error instanceof InsightsError)
				return fail(error.status, { seen: false, message: error.message });
			return fail(503, { seen: false, message: '保存状態を更新できませんでした。' });
		}
	}
} satisfies Actions;
