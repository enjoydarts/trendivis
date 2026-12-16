import { detectGoalTransitions, goalTitles, savedGoalFilters } from './renewal-goals.ts';
import type { RequestEvent } from '@sveltejs/kit';
import type { InsightsCompany, InsightsMarket, InsightsSnapshot } from '@trendivis/contracts';
import { exchangeSessions, type ExchangeCalendarYears } from '@trendivis/providers';
import type { RenewalBrief, RenewalChange, RenewalMarket } from '../../insights/renewal.ts';
import { MarketImportStore } from '../market-import-store.ts';
import { readBenchmarkCloses } from './benchmark-history.ts';
import { demoMarkets } from './demo.ts';
import { renewalHeadline, renewalMetrics } from './renewal-rules.ts';
import { InsightsError, insightsContext } from './service.ts';
import { InsightsSnapshotStore } from './snapshot-store.ts';

type Service = ReturnType<typeof insightsContext>;
type Header = Pick<
	InsightsSnapshot,
	'market' | 'id' | 'scope' | 'session' | 'cutoff' | 'benchmark'
>;
type Candidate = {
	snapshot_id: string;
	market: InsightsMarket;
	session: string;
	scope: Header['scope'] | null;
	source_cutoff: string;
	input_sha256: string;
	benchmark_json: string | null;
	fx_json: string | null;
	time_zone: InsightsSnapshot['timeZone'];
	chunk_count: number;
	next_chunk: number;
};
type BriefRow = {
	summary_json?: string;
	evidence?: string;
	saved?: number;
	unjudged?: number;
	count?: number;
};
type Coverage = {
	id: string;
	pct: number | null;
	previousPct: number | null;
	judged: boolean;
	sector: string | null;
	sectorName: string | null;
};

export function renewalEnabled(env?: { RENEWAL_HOME?: string }) {
	return env?.RENEWAL_HOME === 'enabled';
}

export function renewalContext(event: Pick<RequestEvent, 'platform' | 'locals'>) {
	if (!renewalEnabled(event.platform?.env))
		throw new InsightsError(404, 'renewal_disabled', '振り返りは現在無効です。');
	return insightsContext({
		db: event.platform?.env.DB,
		history: event.platform?.env.HISTORY,
		insightsMode: event.platform?.env.INSIGHTS_MODE,
		authOrigin: event.locals.authOrigin,
		passkeySession: event.locals.passkeySession
	});
}

function dateOffset(session: string, days: number) {
	return new Date(Date.parse(session) + days * 86_400_000).toISOString().slice(0, 10);
}

function calendar(header: Header, years?: ExchangeCalendarYears) {
	return (
		exchangeSessions(header.market, dateOffset(header.session, -75), header.session, years)?.map(
			({ date }) => date
		) ?? []
	);
}

async function digest(value: unknown) {
	return Array.from(
		new Uint8Array(
			await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
		)
	)
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
}

async function compute(
	header: Header,
	companies: InsightsCompany[],
	sessions: string[],
	priorVolumes = new Map<string, number | null | undefined>(),
	benchmark = new Map<string, number>()
) {
	const coverage: Coverage[] = [];
	const events: { event: RenewalChange; material: string; owner?: string; generation?: number }[] =
		[];
	const previousSession = sessions.at(-2);
	for (const company of companies) {
		const metrics = renewalMetrics(company, sessions, priorVolumes.get(company.id), benchmark);
		coverage.push({
			id: company.id,
			pct: metrics.returnPct,
			previousPct: metrics.previousChangePct,
			judged: metrics.judged,
			sector: company.sector,
			sectorName: company.sectorName
		});
		if (!previousSession) continue;
		for (const evidence of metrics.events) {
			const material = await digest([
				header.market,
				company.id,
				header.session,
				previousSession,
				evidence.rule,
				evidence.previous,
				evidence.current,
				evidence.previousThreshold,
				evidence.threshold,
				1
			]);
			const id = await digest([header.id, material]);
			events.push({
				material,
				event: {
					...evidence,
					id,
					market: header.market,
					session: header.session,
					previousSession,
					snapshotId: header.id,
					instrumentId: company.id,
					name: company.name,
					symbol: company.code,
					cutoff: header.cutoff,
					previousClose: metrics.previousClose,
					currentClose: metrics.currentClose,
					basis: 'split_adjusted',
					source: header.id.startsWith('demo-')
						? 'fixture'
						: header.market === 'JP'
							? 'J-Quants'
							: 'EODHD'
				}
			});
		}
	}
	return { coverage, events };
}

function summary(
	header: Header,
	previousSession: string | null,
	counts: Pick<RenewalMarket, 'total' | 'compared' | 'up' | 'flat' | 'down'>
): RenewalMarket {
	const market = {
		...counts,
		market: header.market,
		session: header.session,
		cutoff: header.cutoff,
		previousSession,
		snapshotId: header.id,
		scope: header.scope ?? 'imported',
		indexReturn: header.benchmark?.change == null ? null : header.benchmark.change * 100
	};
	return { ...market, headline: renewalHeadline(market) };
}

async function makeDemo() {
	return Promise.all(
		Object.values(demoMarkets).map(async (header) => {
			const sessions = calendar(header);
			const fixture = header.companies.map((company, index) =>
				index === 0 ? { ...company, volumeRatio20: 2.4 } : company
			);
			const { coverage, events } = await compute(
				header,
				fixture,
				sessions,
				new Map([[fixture[0]!.id, 1]])
			);
			const ratios = coverage.flatMap(({ pct }) => (pct === null ? [] : [pct]));
			const market = summary({ ...header, scope: 'full' }, sessions.at(-2) ?? null, {
				total: coverage.length,
				compared: ratios.length,
				up: ratios.filter((value) => value > 0).length,
				down: ratios.filter((value) => value < 0).length,
				flat: ratios.filter((value) => value === 0).length
			});
			return { market, coverage, events: events.map(({ event }) => event) };
		})
	);
}

let demo: ReturnType<typeof makeDemo> | undefined;
function demoEditions() {
	return (demo ??= makeDemo());
}

export type RenewalBuildSelection = {
	market?: string;
	from?: string;
	to?: string;
	failedOnly?: boolean;
};

export async function advanceRenewalEditions(
	db: D1Database,
	history: R2Bucket,
	years?: ExchangeCalendarYears,
	maximumChunks = 12,
	selection?: RenewalBuildSelection
) {
	const store = new InsightsSnapshotStore(db, history);
	const previousCatalogs = new Map<string, Promise<InsightsSnapshot | null>>();
	const benchmarks = new Map<string, Promise<Map<string, number>>>();
	for (let iteration = 0; iteration < maximumChunks; iteration++) {
		const now = Date.now();
		const row = await db
			.prepare(
				`
			SELECT s.snapshot_id,s.market,s.session,s.scope,s.source_cutoff,s.input_sha256,
				s.benchmark_json,s.fx_json,s.time_zone,s.chunk_count,coalesce(e.next_chunk,0) AS next_chunk
			FROM insights_snapshots s
			JOIN insights_latest_snapshots l ON l.market=s.market AND l.mode=s.mode
			JOIN insights_snapshots current ON current.snapshot_id=l.snapshot_id
			LEFT JOIN renewal_editions e ON e.snapshot_id=s.snapshot_id
			WHERE s.status='complete'
			  AND (?2 IS NULL OR s.market=?2)
			  AND s.session>=coalesce(?3,date(current.session,'-32 days')) AND (?4 IS NULL OR s.session<=?4)
			  AND coalesce(e.status,'building')='building'
			  AND ((?5=1 AND e.failures>0) OR (?5=0 AND coalesce(e.retry_at,0)<=?1))
			ORDER BY (s.snapshot_id=l.snapshot_id) DESC,s.session DESC,s.source_cutoff DESC,s.sequence DESC LIMIT 1
		`
			)
			.bind(
				now,
				selection?.market ?? null,
				selection?.from ?? null,
				selection?.to ?? null,
				selection?.failedOnly ? 1 : 0
			)
			.first<Candidate>();
		if (!row) return;
		const header: Header = {
			id: row.snapshot_id,
			market: row.market,
			session: row.session,
			cutoff: row.source_cutoff,
			scope: row.scope ?? undefined,
			benchmark: row.benchmark_json ? (JSON.parse(row.benchmark_json) as Header['benchmark']) : null
		};
		const dates = calendar(header, years);
		const previous = dates.at(-2) ?? null;
		await db
			.prepare(
				`
			INSERT INTO renewal_editions(snapshot_id,market,session,cutoff,previous_session,input_hash,chunk_count,updated_at)
			VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(snapshot_id) DO NOTHING
		`
			)
			.bind(
				header.id,
				header.market,
				header.session,
				header.cutoff,
				previous,
				row.input_sha256,
				row.chunk_count,
				now
			)
			.run();
		try {
			if (row.next_chunk === row.chunk_count) {
				await finishEdition(db, header, previous);
				continue;
			}
			const companies = await store.getPublishedChunk(header.market, header.id, row.next_chunk);
			if (!companies) throw new Error('Snapshot chunk unavailable');
			if (!previousCatalogs.has(header.id))
				previousCatalogs.set(
					header.id,
					(async () => {
						const prior = previous
							? await db
									.prepare(
										`
					SELECT snapshot_id FROM insights_snapshots
					WHERE status='complete' AND market=? AND session=? AND source_cutoff<=? AND scope IS ?
					ORDER BY source_cutoff DESC,sequence DESC LIMIT 1
				`
									)
									.bind(header.market, previous, header.cutoff, row.scope)
									.first<{ snapshot_id: string }>()
							: null;
						return prior ? store.getOriginalCatalog(header.market, prior.snapshot_id) : null;
					})()
				);
			if (!benchmarks.has(header.id))
				benchmarks.set(
					header.id,
					(async () => {
						const from = dates.at(-22);
						if (!from) return new Map<string, number>();
						const timeline = exchangeSessions(header.market, from, header.session, years);
						if (!timeline) return new Map<string, number>();
						const bars = await readBenchmarkCloses(
							new MarketImportStore(db, history),
							header.market,
							{ from, to: header.session },
							{
								windows: timeline.map(({ date, closesAt }) => ({
									session: date,
									notBefore: closesAt
								})),
								cutoff: header.cutoff
							}
						).catch(() => []);
						return new Map(
							bars.flatMap(({ session, close }) => (close === null ? [] : [[session, close]]))
						);
					})()
				);
			const [prior, benchmark] = await Promise.all([
				previousCatalogs.get(header.id)!,
				benchmarks.get(header.id)!
			]);
			const volumes = new Map(prior?.companies.map(({ id, volumeRatio20 }) => [id, volumeRatio20]));
			const result = await compute(header, companies, dates, volumes, benchmark);
			if (prior && previous) {
				const metadata: InsightsSnapshot = {
					...header,
					timeZone: row.time_zone,
					fx: row.fx_json ? (JSON.parse(row.fx_json) as InsightsSnapshot['fx']) : null,
					companies
				};
				result.events.push(...(await personalGoalEvents(db, prior, metadata, result.coverage)));
			}
			const guards = [header.id, row.next_chunk];
			const statements = [
				db
					.prepare(
						`
				INSERT INTO renewal_coverage
				SELECT ?1,json_extract(value,'$.id'),json_extract(value,'$.pct'),json_extract(value,'$.previousPct'),
					json_extract(value,'$.sector'),json_extract(value,'$.sectorName'),json_extract(value,'$.judged')
				FROM json_each(?3) WHERE EXISTS(SELECT 1 FROM renewal_editions WHERE snapshot_id=?1 AND next_chunk=?2 AND status='building')
				ON CONFLICT DO NOTHING
			`
					)
					.bind(...guards, JSON.stringify(result.coverage))
			];
			for (let i = 0; i < result.events.length; i += 40) {
				statements.push(
					db
						.prepare(
							`
					INSERT INTO renewal_events
					SELECT json_extract(value,'$.event.id'),?1,json_extract(value,'$.event.instrumentId'),
						json_extract(value,'$.event.rule'),json_extract(value,'$.event'),json_extract(value,'$.material'),
						json_extract(value,'$.owner'),json_extract(value,'$.generation')
					FROM json_each(?3) WHERE EXISTS(SELECT 1 FROM renewal_editions WHERE snapshot_id=?1 AND next_chunk=?2 AND status='building')
					ON CONFLICT DO NOTHING
				`
						)
						.bind(...guards, JSON.stringify(result.events.slice(i, i + 40)))
				);
			}
			statements.push(
				db
					.prepare(
						`
				UPDATE renewal_editions SET next_chunk=next_chunk+1,updated_at=?3,failures=0,retry_at=0
				WHERE snapshot_id=?1 AND next_chunk=?2 AND status='building'
			`
					)
					.bind(...guards, now)
			);
			await db.batch(statements);
			if (row.next_chunk + 1 === row.chunk_count) await finishEdition(db, header, previous);
		} catch {
			await db
				.prepare(
					`
				UPDATE renewal_editions SET failures=failures+1,retry_at=?3,updated_at=?4
				WHERE snapshot_id=?1 AND next_chunk=?2 AND status='building'
			`
				)
				.bind(row.snapshot_id, row.next_chunk, now + 15 * 60_000, now)
				.run();
		}
	}
}

async function personalGoalEvents(
	db: D1Database,
	previous: InsightsSnapshot,
	current: InsightsSnapshot,
	coverage: Coverage[]
) {
	const saved = await db
		.prepare(
			`
		SELECT owner_key,instrument_id,created_at,updated_at,goals_json,budget_yen,budget_usd
		FROM insights_saved_company WHERE mode='private' AND market=? AND created_at<=?
			AND instrument_id IN(SELECT value FROM json_each(?))
	`
		)
		.bind(
			current.market,
			Date.parse(previous.cutoff),
			JSON.stringify(coverage.map((row) => row.id))
		)
		.all<{
			owner_key: string;
			instrument_id: string;
			created_at: number;
			updated_at: number;
			goals_json: string;
			budget_yen: string | null;
			budget_usd: string | null;
		}>();
	if (!saved.results.length) return [];
	const previousById = new Map(previous.companies.map((company) => [company.id, company]));
	const currentById = new Map(current.companies.map((company) => [company.id, company]));
	const events: { event: RenewalChange; material: string; owner: string; generation: number }[] =
		[];
	for (const savedRow of saved.results) {
		const previousCompany = previousById.get(savedRow.instrument_id);
		const currentCompany = currentById.get(savedRow.instrument_id);
		if (!previousCompany || !currentCompany) continue;
		const filters = savedGoalFilters(savedRow.goals_json, savedRow.budget_yen, savedRow.budget_usd);
		for (const change of detectGoalTransitions({
			previous,
			current,
			previousCompany,
			currentCompany,
			filters,
			definitionUpdatedAt: savedRow.updated_at
		})) {
			const rule = `${change.transition}:${change.goal}`;
			const previousValue = change.prior.value;
			const currentValue = change.check.value;
			if (
				previousValue === null ||
				currentValue === null ||
				change.prior.threshold === null ||
				change.check.threshold === null
			)
				continue;
			const material = await digest([
				current.market,
				currentCompany.id,
				current.session,
				previous.session,
				rule,
				savedRow.owner_key,
				savedRow.created_at,
				filters,
				previousValue,
				currentValue,
				change.prior.threshold,
				change.check.threshold,
				1
			]);
			const label = goalTitles[change.goal];
			events.push({
				material,
				owner: savedRow.owner_key,
				generation: savedRow.created_at,
				event: {
					id: await digest([current.id, material]),
					market: current.market,
					session: current.session,
					previousSession: previous.session,
					snapshotId: current.id,
					instrumentId: currentCompany.id,
					name: currentCompany.name,
					symbol: currentCompany.code,
					rule,
					goalFilters: { ...filters, goals: [change.goal] },
					title: `${label}の保存条件に${change.transition === 'GOAL_ENTER' ? '一致しました' : '一致しなくなりました'}`,
					question: `期限にも「${label}」の保存条件に一致するか？`,
					previous: previousValue,
					current: currentValue,
					previousThreshold: change.prior.threshold,
					threshold: change.check.threshold,
					unit: 'saved-goal',
					source: current.market === 'JP' ? 'J-Quants' : 'EODHD',
					basis: 'split_adjusted',
					cutoff: current.cutoff,
					previousClose: previousCompany.close,
					currentClose: currentCompany.close
				}
			});
		}
	}
	return events;
}

async function finishEdition(db: D1Database, header: Header, previous: string | null) {
	const counts = await db
		.prepare(
			`
		SELECT count(*) AS total,count(change_pct) AS compared,
			count(CASE WHEN change_pct>0 THEN 1 END) AS up,
			count(CASE WHEN change_pct=0 THEN 1 END) AS flat,
			count(CASE WHEN change_pct<0 THEN 1 END) AS down
		FROM renewal_coverage WHERE snapshot_id=?
	`
		)
		.bind(header.id)
		.first<Pick<RenewalMarket, 'total' | 'compared' | 'down' | 'up' | 'flat'>>();
	if (!counts) return;
	const [common, distribution] = await db.batch<{
		amount: number;
		up: number;
		previous_up: number;
		sector: string | null;
		name: string | null;
		total: number;
		compared: number;
		median: number | null;
	}>([
		db
			.prepare(
				`SELECT count(*) amount,count(CASE WHEN change_pct>0 THEN 1 END) up,
			count(CASE WHEN previous_change_pct>0 THEN 1 END) previous_up
			FROM renewal_coverage WHERE snapshot_id=? AND change_pct IS NOT NULL AND previous_change_pct IS NOT NULL`
			)
			.bind(header.id),
		db
			.prepare(
				`WITH eligible AS (
			SELECT sector,sector_name,change_pct FROM renewal_coverage WHERE snapshot_id=? AND change_pct IS NOT NULL
		), expanded AS (
			SELECT sector,sector_name,change_pct FROM eligible WHERE sector IS NOT NULL AND sector_name IS NOT NULL
			UNION ALL SELECT NULL,NULL,change_pct FROM eligible
		), numbered AS (
			SELECT sector,sector_name,change_pct,
				row_number() OVER (PARTITION BY sector ORDER BY change_pct) AS row,
				count(*) OVER (PARTITION BY sector) AS n
			FROM expanded
		)
		SELECT sector,max(sector_name) name,max(n) compared,avg(change_pct) median,
			CASE WHEN sector IS NULL THEN ?2 ELSE (SELECT count(*) FROM renewal_coverage WHERE snapshot_id=?1 AND sector=numbered.sector) END total
		FROM numbered WHERE row IN ((n+1)/2,(n+2)/2) GROUP BY sector`
			)
			.bind(header.id, counts.total)
	]);
	const commonCounts = common?.results[0];
	const median = distribution?.results.find((row) => row.sector === null)?.median ?? null;
	const market = summary(header, previous, counts);
	market.commonCompared = commonCounts?.amount ?? 0;
	market.breadthDifference =
		commonCounts?.amount && counts.total && commonCounts.amount / counts.total >= 0.8
			? (100 * (commonCounts.up - commonCounts.previous_up)) / commonCounts.amount
			: null;
	market.median = median;
	market.industries =
		median === null || !counts.total || counts.compared / counts.total < 0.8
			? []
			: (distribution?.results ?? [])
					.flatMap((row) =>
						row.sector &&
						row.name &&
						row.median !== null &&
						row.compared >= 20 &&
						row.compared / row.total >= 0.8
							? [
									{
										code: row.sector,
										name: row.name,
										total: row.total,
										compared: row.compared,
										median: row.median,
										difference: row.median - median
									}
								]
							: []
					)
					.sort(
						(a, b) =>
							Math.abs(b.difference) - Math.abs(a.difference) || a.code.localeCompare(b.code)
					)
					.slice(0, 8);
	if (
		market.compared &&
		market.compared / market.total >= 0.8 &&
		!market.headline.includes('過半数')
	) {
		if (market.breadthDifference !== null && Math.abs(market.breadthDifference) >= 15) {
			market.headline = `上昇銘柄の割合は前取引日から ${Math.abs(market.breadthDifference).toFixed(1)} ポイント${market.breadthDifference > 0 ? '増え' : '減り'}ました`;
		} else if (market.industries[0] && Math.abs(market.industries[0].difference) >= 2) {
			const industry = market.industries[0];
			market.headline = `${industry.name}の騰落率中央値は全対象の中央値を ${Math.abs(industry.difference).toFixed(1)} ポイント${industry.difference > 0 ? '上回り' : '下回り'}ました`;
		}
	}

	await db
		.prepare(
			`
		UPDATE renewal_editions SET status='complete', summary_json=?2, published_at=?3,updated_at=?3
		WHERE snapshot_id=?1 AND next_chunk=chunk_count AND status='building'
		AND ?4=(SELECT company_count FROM insights_snapshots WHERE snapshot_id=?1 AND status='complete')
	`
		)
		.bind(header.id, JSON.stringify(market), Date.now(), counts.total)
		.run();
}

export async function renewalEvent(service: Service, id: string): Promise<RenewalChange | null> {
	if (!/^[a-f0-9]{64}$/.test(id)) return null;
	if (service.mode === 'demo')
		return (
			(await demoEditions()).flatMap((edition) => edition.events).find((item) => item.id === id) ??
			null
		);
	const row = await service.db
		.prepare(
			`
		SELECT r.evidence FROM renewal_events r JOIN renewal_editions e USING(snapshot_id)
		WHERE r.event_id=? AND e.status='complete' AND (r.owner_key IS NULL OR (r.owner_key=?2 AND EXISTS (
			SELECT 1 FROM insights_saved_company w WHERE w.owner_key=?2 AND w.mode='private' AND w.market=e.market
				AND w.instrument_id=r.instrument_id AND w.created_at=r.save_generation)))
	`
		)
		.bind(id, service.owner)
		.first<{ evidence: string }>();
	return row ? (JSON.parse(row.evidence) as RenewalChange) : null;
}

const latestEditions = `
	SELECT e.snapshot_id,e.market,e.session,e.summary_json FROM renewal_editions e
	WHERE e.status='complete' AND e.snapshot_id=(
		SELECT r.snapshot_id FROM renewal_editions r
		JOIN insights_snapshots s ON s.snapshot_id=r.snapshot_id
		WHERE r.market=e.market AND r.status='complete'
		ORDER BY (s.scope='full') DESC,r.session DESC,r.cutoff DESC,s.sequence DESC LIMIT 1
	)
`;

export async function renewalBrief(
	service: Service,
	market: 'ALL' | InsightsMarket,
	{ savedLimit = 3, rule = null }: { savedLimit?: number; rule?: string | null } = {}
): Promise<RenewalBrief> {
	const all = market === 'ALL';
	const db = service.db;
	if (service.mode === 'demo') {
		const editions = (await demoEditions()).filter(
			(edition) => all || edition.market.market === market
		);
		const [saved, receipts] = await Promise.all([
			db
				.prepare(
					'SELECT market,instrument_id,created_at FROM insights_saved_company WHERE owner_key=? AND mode=?'
				)
				.bind(service.owner, service.mode)
				.all<{ market: string; instrument_id: string; created_at: number }>(),
			db
				.prepare(
					'SELECT event_id,save_generation FROM renewal_receipts WHERE owner_key=? AND mode=?'
				)
				.bind(service.owner, service.mode)
				.all<{ event_id: string; save_generation: number }>()
		]);
		const selected = saved.results.filter((item) => all || item.market === market);
		const keys = new Map(
			selected.map((item) => [item.market + ':' + item.instrument_id, item.created_at])
		);
		const acked = new Set(
			receipts.results.map((item) => item.event_id + ':' + item.save_generation)
		);
		const events = editions.flatMap((edition) => edition.events);
		const unread = events.filter((event) => {
			const generation = keys.get(event.market + ':' + event.instrumentId);
			return (
				generation !== undefined &&
				(!rule || event.rule.split(':')[0] === rule) &&
				!acked.has(event.id + ':' + generation)
			);
		});
		return {
			markets: editions
				.map((edition) => edition.market)
				.sort((a, b) => b.cutoff.localeCompare(a.cutoff)),
			savedCount: selected.length,
			unjudgedCount: selected.filter(
				(item) =>
					!editions
						.find((edition) => edition.market.market === item.market)
						?.coverage.some((coverage) => coverage.id === item.instrument_id && coverage.judged)
			).length,
			unreadCount: new Set(unread.map((event) => event.market + ':' + event.instrumentId)).size,
			saved: unread,
			examples: editions
				.flatMap((edition) => {
					const candidates = edition.events.filter(
						(event) => !keys.has(event.market + ':' + event.instrumentId)
					);
					return [...new Map(candidates.map((event) => [event.instrumentId, event])).values()].map(
						(event, index) => ({ event, index })
					);
				})
				.sort((a, b) => a.index - b.index)
				.slice(0, 3)
				.map(({ event }) => event),
			ready: []
		};
	}

	// Match a receipt across equivalent revisions while keeping substantive corrections visible.
	const unreadQuery = `
		SELECT r.evidence,r.event_id,r.instrument_id,e.market,e.session,e.cutoff,r.rule_id
		FROM insights_saved_company w
		JOIN renewal_events r ON r.instrument_id=w.instrument_id
		JOIN renewal_editions e ON e.snapshot_id=r.snapshot_id AND e.market=w.market AND e.status='complete'
		JOIN insights_snapshots initial ON initial.snapshot_id=w.snapshot_id
		LEFT JOIN renewal_saved_boundaries b ON b.owner_key=w.owner_key AND b.market=w.market AND b.instrument_id=w.instrument_id AND b.save_generation=w.created_at
		WHERE w.owner_key=?1 AND w.mode='private' AND (?2='ALL' OR e.market=?2)
		AND (r.owner_key IS NULL OR (r.owner_key=w.owner_key AND r.save_generation=w.created_at))
		AND e.session>max(initial.session,coalesce(b.session,initial.session))
		AND e.snapshot_id = (
			SELECT ed.snapshot_id FROM renewal_editions ed JOIN insights_snapshots ss ON ss.snapshot_id=ed.snapshot_id
			WHERE ed.market=e.market AND ed.session=e.session AND ed.status='complete'
			ORDER BY (ss.scope='full') DESC,ed.cutoff DESC,ss.sequence DESC LIMIT 1
		)
	`;
	const unread = `SELECT x.* FROM (${unreadQuery}) x WHERE (?3 IS NULL OR x.rule_id=?3 OR x.rule_id LIKE ?3||':%') AND NOT EXISTS(
		SELECT 1 FROM renewal_receipts a JOIN renewal_events ack ON ack.event_id=a.event_id
		JOIN renewal_events active ON active.event_id=x.event_id AND active.material_hash=ack.material_hash
		JOIN insights_saved_company w ON w.owner_key=a.owner_key AND w.mode=a.mode AND w.market=a.market AND w.instrument_id=a.instrument_id AND w.created_at=a.save_generation
		WHERE a.owner_key=?1 AND a.mode='private'
	)`;
	const [marketRows, savedCounts, unreadCount, personal, examples] = await db.batch<BriefRow>([
		db
			.prepare(`SELECT summary_json FROM (${latestEditions}) WHERE ?='ALL' OR market=?`)
			.bind(market, market),
		db
			.prepare(
				`SELECT count(*) AS saved, count(CASE WHEN c.judged IS NOT 1 THEN 1 END) AS unjudged
			FROM insights_saved_company w LEFT JOIN (${latestEditions}) e ON e.market=w.market
			LEFT JOIN renewal_coverage c ON c.snapshot_id=e.snapshot_id AND c.instrument_id=w.instrument_id
			WHERE w.owner_key=? AND w.mode='private' AND (?='ALL' OR w.market=?)`
			)
			.bind(service.owner, market, market),
		db
			.prepare(
				`SELECT count(*) AS count FROM (SELECT market,instrument_id FROM (${unread}) GROUP BY 1,2)`
			)
			.bind(service.owner, market, rule),
		db
			.prepare(
				`WITH unseen AS (${unread}), picks AS (
			SELECT market,instrument_id,max(cutoff) latest,count(distinct rule_id) score
			FROM unseen GROUP BY 1,2 ORDER BY latest DESC,score DESC,instrument_id LIMIT ?4
		), rows AS (
			SELECT u.*,row_number() OVER(PARTITION BY u.market,u.instrument_id ORDER BY u.cutoff DESC,u.rule_id) item
			FROM unseen u JOIN picks p USING(market,instrument_id)
		)
		SELECT evidence FROM rows WHERE item<=CASE WHEN ?4=3 THEN 2 ELSE 10 END ORDER BY cutoff DESC,instrument_id,rule_id`
			)
			.bind(service.owner, market, rule, savedLimit),
		db
			.prepare(
				`WITH choices AS (
			SELECT r.evidence,e.market,r.instrument_id,
				count(*) OVER(PARTITION BY e.market,r.instrument_id) score,
				row_number() OVER(PARTITION BY e.market,r.instrument_id ORDER BY r.rule_id) item
			FROM (${latestEditions}) e JOIN renewal_events r USING(snapshot_id)
			WHERE r.owner_key IS NULL AND (?2='ALL' OR e.market=?2) AND NOT EXISTS (
				SELECT 1 FROM insights_saved_company w WHERE w.owner_key=?1 AND w.mode='private'
				AND w.market=e.market AND w.instrument_id=r.instrument_id
			)
		)
		SELECT evidence FROM (SELECT *,row_number() OVER(PARTITION BY market ORDER BY score DESC,instrument_id) market_rank
			FROM choices WHERE item=1) ORDER BY market_rank,score DESC,market,instrument_id LIMIT 3`
			)
			.bind(service.owner, market)
	]);
	const parsedEvents = (rows: D1Result<BriefRow> | undefined) =>
		(rows?.results ?? []).map((row) => JSON.parse(String(row.evidence)) as RenewalChange);
	return {
		markets: (marketRows?.results ?? [])
			.map((row) => JSON.parse(String(row.summary_json)) as RenewalMarket)
			.sort((a, b) => b.cutoff.localeCompare(a.cutoff)),
		savedCount: Number(savedCounts?.results[0]?.saved ?? 0),
		unjudgedCount: Number(savedCounts?.results[0]?.unjudged ?? 0),
		unreadCount: Number(unreadCount?.results[0]?.count ?? 0),
		saved: parsedEvents(personal),
		examples: parsedEvents(examples),
		ready: []
	};
}

export async function acknowledgeRenewalEvents(service: Service, ids: string[]) {
	const events = await Promise.all(ids.map((id) => renewalEvent(service, id)));
	if (events.some((item) => item === null))
		throw new InsightsError(404, 'event_not_found', 'この変化は見つかりませんでした。');
	const operation = crypto.randomUUID();
	const now = Date.now();
	const result = await service.db.batch(
		events.flatMap((event) =>
			event
				? [
						service.db
							.prepare(
								`
		INSERT INTO renewal_receipts
		SELECT owner_key,mode,?,market,instrument_id,created_at,?,?
		FROM insights_saved_company WHERE owner_key=? AND mode=? AND market=? AND instrument_id=?
		ON CONFLICT DO NOTHING
	`
							)
							.bind(
								event.id,
								now,
								operation,
								service.owner,
								service.mode,
								event.market,
								event.instrumentId
							)
					]
				: []
		)
	);
	return result.some((item) => item.meta.changes) ? operation : null;
}

export async function acknowledgeRenewalEvent(service: Service, id: string) {
	return (await acknowledgeRenewalEvents(service, [id])) !== null;
}

export async function undoRenewalAcknowledgment(service: Service, operation: string) {
	const result = await service.db
		.prepare(
			`
		DELETE FROM renewal_receipts AS receipt WHERE owner_key=? AND mode=? AND operation_id=?
		AND acknowledged_at>=?
		AND EXISTS(SELECT 1 FROM insights_saved_company w WHERE w.owner_key=receipt.owner_key AND w.mode=receipt.mode
			AND w.market=receipt.market AND w.instrument_id=receipt.instrument_id AND w.created_at=receipt.save_generation)
	`
		)
		.bind(service.owner, service.mode, operation, Date.now() - 15 * 60_000)
		.run();
	return result.meta.changes > 0;
}

export async function renewalChanges(
	service: Service,
	market: 'ALL' | InsightsMarket,
	snapshotId: string | null,
	rule: string | null,
	offset: number
) {
	if (service.mode === 'demo') {
		const editions = (await demoEditions()).filter(
			(edition) =>
				(market === 'ALL' || edition.market.market === market) &&
				(!snapshotId || edition.market.snapshotId === snapshotId)
		);
		const events = editions
			.flatMap((edition) => edition.events)
			.filter((event) => !rule || event.rule === rule);
		return {
			markets: editions.map((edition) => edition.market),
			events: events.slice(offset, offset + 26)
		};
	}
	const editions = snapshotId
		? `SELECT snapshot_id,market,session,summary_json FROM renewal_editions WHERE snapshot_id=?1 AND status='complete'`
		: `SELECT * FROM (${latestEditions}) WHERE ?1 IS NULL`;
	const selected = `SELECT * FROM (${editions}) WHERE (?2='ALL' OR market=?2)`;
	const [marketRows, events] = await service.db.batch<BriefRow>([
		service.db.prepare(`SELECT summary_json FROM (${selected})`).bind(snapshotId, market),
		service.db
			.prepare(
				`SELECT r.evidence FROM (${selected}) e JOIN renewal_events r USING(snapshot_id)
			WHERE r.owner_key IS NULL AND (?3 IS NULL OR r.rule_id=?3) ORDER BY e.session DESC,e.market,r.instrument_id,r.rule_id LIMIT 26 OFFSET ?4`
			)
			.bind(snapshotId, market, rule, offset)
	]);
	return {
		markets: (marketRows?.results ?? []).map(
			(row) => JSON.parse(String(row.summary_json)) as RenewalMarket
		),
		events: (events?.results ?? []).map((row) => JSON.parse(String(row.evidence)) as RenewalChange)
	};
}

export async function renewalMarketEdition(
	service: Service,
	market: InsightsMarket,
	snapshotId?: string | null
) {
	if (service.mode === 'demo') {
		return (
			(await demoEditions()).find(
				(edition) =>
					edition.market.market === market &&
					(!snapshotId || edition.market.snapshotId === snapshotId)
			)?.market ?? null
		);
	}
	const row = await service.db
		.prepare(
			snapshotId
				? "SELECT summary_json FROM renewal_editions WHERE market=?1 AND snapshot_id=?2 AND status='complete'"
				: `SELECT summary_json FROM (${latestEditions}) WHERE market=?1 AND ?2 IS NULL`
		)
		.bind(market, snapshotId ?? null)
		.first<{ summary_json: string }>();
	return row ? (JSON.parse(row.summary_json) as RenewalMarket) : null;
}
