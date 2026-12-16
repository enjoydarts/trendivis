import {
	exchangeCalendarCoverage,
	exchangeSessions,
	type ExchangeCalendarYears
} from '@trendivis/providers';
import { evaluateInsights } from '@trendivis/core';
import { InsightsSnapshotStore } from './snapshot-store.ts';
import type { InsightsSnapshot } from '@trendivis/contracts';
import type { RenewalChange, RenewalReview } from '../../insights/renewal.ts';
import { readStoredPriceAnalysis } from './price-analysis.ts';
import { readBenchmarkCloses } from './benchmark-history.ts';
import { MarketImportStore } from '../market-import-store.ts';

type ObservationRow = {
	id: string;
	name: string;
	instrument_id: string;
	market: 'JP' | 'US';
	anchor_session: string;
	snapshot_id: string;
	question_text: string;
	note: string | null;
	status: string;
	created_at: number;
};
type ResultRow = {
	id: string;
	result_version: number;
	result_id: string;
	horizon: number;
	due_session: string;
	state: string;
	result_state: string;
	answer: string | null;
	reviewed_at: number | null;
	return_pct: number | null;
	benchmark_pct: number | null;
	matching_days: number | null;
	valid_days: number;
	reason: string | null;
};
const horizons = [1, 5, 20] as const;
const id = () => crypto.randomUUID();

export function dueSession(
	market: 'JP' | 'US',
	anchor: string,
	horizon: number,
	years?: Parameters<typeof exchangeSessions>[3]
) {
	const end = new Date(Date.parse(anchor + 'T00:00:00Z') + (horizon * 4 + 35) * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const coverage = exchangeCalendarCoverage(market, years);
	const dates =
		exchangeSessions(market, anchor, end > coverage.to ? coverage.to : end, years)?.map(
			({ date }) => date
		) ?? [];
	const start = dates.indexOf(anchor);
	return start < 0 ? null : (dates[start + horizon] ?? null);
}

export async function createObservation(
	db: D1Database,
	input: {
		owner: string;
		mode: 'private' | 'demo';
		event: RenewalChange;
		clientRequestId: string;
		horizons?: number[];
		note?: string;
		calendarYears?: ExchangeCalendarYears;
		anchor?: { session: string; snapshotId: string };
	}
) {
	if (!/^[a-zA-Z0-9-]{8,80}$/.test(input.clientRequestId))
		throw new TypeError('Invalid request id');
	const selected = [...new Set(input.horizons ?? [5])].filter((h): h is 1 | 5 | 20 =>
		horizons.includes(h as 1 | 5 | 20)
	);
	if (!selected.length || selected.length > 3)
		throw new TypeError('Choose one or more supported horizons');
	const observationId = id();
	const anchor = input.anchor ?? input.event;
	const statements = [
		db
			.prepare(
				`INSERT OR IGNORE INTO renewal_observations(id,owner_key,mode,instrument_id,market,source_event_id,evidence_json,anchor_type,anchor_session,snapshot_id,created_at,question_id,question_text,horizons_json,note,client_request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
			)
			.bind(
				observationId,
				input.owner,
				input.mode,
				input.event.instrumentId,
				input.event.market,
				input.event.id,
				JSON.stringify(input.event),
				input.anchor ? 'current' : 'event',
				anchor.session,
				anchor.snapshotId,
				Date.now(),
				input.event.rule,
				input.event.question,
				JSON.stringify(selected),
				input.note?.slice(0, 1000) ?? null,
				input.clientRequestId
			)
	];
	for (const horizon of selected) {
		const due = dueSession(input.event.market, anchor.session, horizon, input.calendarYears);
		if (!due) throw new RangeError('Trading calendar does not cover the observation horizon');
		statements.push(
			db
				.prepare(
					`INSERT OR IGNORE INTO renewal_observation_results(id,observation_id,horizon,due_session) SELECT ?,id,?,? FROM renewal_observations WHERE owner_key=? AND mode=? AND client_request_id=? AND source_event_id=? AND horizons_json=? AND anchor_session=?`
				)
				.bind(
					id(),
					horizon,
					due,
					input.owner,
					input.mode,
					input.clientRequestId,
					input.event.id,
					JSON.stringify(selected),
					anchor.session
				)
		);
	}
	await db.batch(statements);
	return db
		.prepare(
			'SELECT * FROM renewal_observations WHERE owner_key=? AND mode=? AND client_request_id=? AND source_event_id=? AND horizons_json=?'
		)
		.bind(input.owner, input.mode, input.clientRequestId, input.event.id, JSON.stringify(selected))
		.first<ObservationRow>();
}

export async function listObservations(db: D1Database, owner: string, mode: string) {
	const { results } = await db
		.prepare(
			`SELECT o.*,json_extract(o.evidence_json,'$.name') AS name,r.id result_id,r.horizon,r.due_session,r.state result_state,r.version AS result_version,r.answer,r.reviewed_at,r.return_pct,r.benchmark_pct,r.matching_days,r.valid_days,r.reason FROM renewal_observations o JOIN renewal_observation_results r ON r.observation_id=o.id WHERE o.owner_key=? AND o.mode=? ORDER BY r.due_session,o.created_at DESC`
		)
		.bind(owner, mode)
		.all<ObservationRow & ResultRow>();
	return results;
}

export async function reviewObservation(
	db: D1Database,
	owner: string,
	mode: string,
	resultId: string,
	version: number
) {
	return db
		.prepare(
			`UPDATE renewal_observation_results SET reviewed_at=? WHERE id=? AND version=? AND reviewed_at IS NULL AND observation_id IN (SELECT id FROM renewal_observations WHERE owner_key=? AND mode=?) AND state IN ('ready','unavailable')`
		)
		.bind(Date.now(), resultId, version, owner, mode)
		.run();
}
export async function updateObservationNote(
	db: D1Database,
	owner: string,
	mode: string,
	observationId: string,
	note: string,
	version: number
) {
	return db
		.prepare(
			`UPDATE renewal_observations SET note=?,version=version+1 WHERE id=? AND owner_key=? AND mode=? AND version=? AND status!='archived'`
		)
		.bind(note.slice(0, 1000), observationId, owner, mode, version)
		.run();
}
export async function archiveObservation(
	db: D1Database,
	owner: string,
	mode: string,
	observationId: string,
	version: number
) {
	return db
		.prepare(
			`UPDATE renewal_observations SET status='archived',version=version+1 WHERE id=? AND owner_key=? AND mode=? AND version=? AND status!='archived'`
		)
		.bind(observationId, owner, mode, version)
		.run();
}

type OutcomePoint = {
	session: string;
	close: number | null;
	sma20?: number | null;
	rsi14?: number | null;
	rvol20?: number | null;
};

export function evaluateObservation(points: OutcomePoint[], dates: string[], rule: string) {
	const byDate = new Map(points.map((point) => [point.session, point]));
	const first = byDate.get(dates[0] ?? '')?.close;
	const last = byDate.get(dates.at(-1) ?? '')?.close;
	const answers = dates.slice(1).map((date) => {
		const p = byDate.get(date);
		if (p?.close == null) return null;
		switch (rule) {
			case 'SMA20_UP':
				return p.sma20 == null ? null : p.close > p.sma20;
			case 'SMA20_DOWN':
				return p.sma20 == null ? null : p.close < p.sma20;
			case 'RVOL20_SPIKE':
				return p.rvol20 == null ? null : p.rvol20 >= 1;
			case 'RSI14_LOW':
			case 'RSI14_RECOVER':
				return p.rsi14 == null ? null : p.rsi14 >= 30;
			case 'RSI14_COOL':
			case 'RSI14_HIGH':
				return p.rsi14 == null ? null : p.rsi14 <= 70;
			default:
				return null;
		}
	});
	return {
		answer: answers.at(-1) ?? null,
		validDays: answers.filter((value) => value !== null).length,
		matchingDays: answers.filter((value) => value === true).length,
		returnPct: first != null && first > 0 && last != null ? (last / first - 1) * 100 : null,
		proof: dates.map((date, index) => ({
			date,
			close: byDate.get(date)?.close ?? null,
			answer: index ? answers[index - 1] : null
		}))
	};
}

export async function advanceRenewalObservations(
	db: D1Database,
	bucket: R2Bucket,
	years?: ExchangeCalendarYears,
	limit = 20,
	now = Date.now()
) {
	const { results } = await db
		.prepare(
			`
		SELECT r.id AS result_id,r.state,r.version,r.due_session,o.id,o.instrument_id,o.market,o.evidence_json,
			o.anchor_session,o.question_id
		FROM renewal_observation_results r
		JOIN renewal_observations o ON o.id=r.observation_id
		WHERE r.state IN ('scheduled','unavailable') AND r.due_session<=date(?1,'unixepoch')
			AND o.status='active' AND o.mode='private'
			AND (r.state='scheduled' OR r.due_session>=date(?1,'unixepoch','-14 days'))
		ORDER BY (r.state='scheduled') DESC,r.due_session DESC LIMIT ?2
	`
		)
		.bind(Math.floor(now / 1000), limit)
		.all<{
			result_id: string;
			state: string;
			version: number;
			due_session: string;
			id: string;
			instrument_id: string;
			market: 'JP' | 'US';
			anchor_session: string;
			question_id: string;
			evidence_json: string;
		}>();
	let advanced = 0;
	const store = new InsightsSnapshotStore(db, bucket);
	const catalogs = new Map<string, Promise<InsightsSnapshot | null>>();
	let goalJobs = 0;
	for (const row of results) {
		const sessions = exchangeSessions(row.market, row.anchor_session, row.due_session, years);
		const closing = sessions?.at(-1);
		if (!sessions || closing?.date !== row.due_session || now < Date.parse(closing.closesAt))
			continue;
		const evidence = JSON.parse(row.evidence_json) as RenewalChange;
		if (evidence.goalFilters && ++goalJobs > 2) continue;

		const analysis = await readStoredPriceAnalysis({
			db,
			bucket,
			market: row.market,
			instrumentId: row.instrument_id,
			session: row.due_session,
			period: '1y',
			calendarYears: years
		}).catch(() => null);
		if (!analysis) continue;
		const dates = sessions.map(({ date }) => date);
		const result = evaluateObservation(
			analysis.basis === 'split_adjusted' ? analysis.points : [],
			dates,
			row.question_id
		);
		if (evidence.goalFilters) {
			const filters = evidence.goalFilters;
			const answers = await Promise.all(
				dates.slice(1).map(async (session) => {
					const key = row.market + ':' + session;
					if (!catalogs.has(key))
						catalogs.set(
							key,
							(async () => {
								const snapshot = await db
									.prepare(
										`
						SELECT snapshot_id FROM insights_snapshots WHERE market=? AND session=? AND status='complete'
						ORDER BY (scope='full') DESC,source_cutoff,sequence LIMIT 1
					`
									)
									.bind(row.market, session)
									.first<{ snapshot_id: string }>();
								return snapshot ? store.getOriginalCatalog(row.market, snapshot.snapshot_id) : null;
							})()
						);
					const catalog = await catalogs.get(key);
					const company = catalog?.companies.find((item) => item.id === row.instrument_id);
					if (!catalog || !company) return null;
					const state = evaluateInsights(catalog, company, filters).checks[0]?.state;
					return !state || state === 'unknown' ? null : state === 'match';
				})
			);
			result.answer = answers.at(-1) ?? null;
			result.validDays = answers.filter((answer) => answer !== null).length;
			result.matchingDays = answers.filter((answer) => answer === true).length;
			for (const [index, point] of result.proof.entries())
				if (index) point.answer = answers[index - 1] ?? null;
		}

		if (result.returnPct === null && now < Date.parse(closing.closesAt) + 48 * 3_600_000) continue;
		if (result.returnPct === null && row.state === 'unavailable') continue;
		const benchmark = await readBenchmarkCloses(new MarketImportStore(db, bucket), row.market, {
			from: row.anchor_session,
			to: row.due_session
		}).catch(() => []);
		const bench = evaluateObservation(benchmark, dates, '').returnPct;
		const state = result.returnPct === null ? 'unavailable' : 'ready';
		const reason =
			row.state === 'unavailable'
				? '遅着した価格で更新しました。'
				: state === 'unavailable'
					? '期限日の比較可能な終値がありません。'
					: result.answer === null
						? '期限日の判定に必要な指標がありません。'
						: null;
		const [, saved] = await db.batch([
			db
				.prepare(
					`INSERT INTO renewal_observation_result_history
				SELECT id,version,?,json_object('state',state,'reason',reason,'answer',answer,'proof',proof_json)
				FROM renewal_observation_results WHERE id=? AND version=? AND state='unavailable'
				ON CONFLICT DO NOTHING`
				)
				.bind(now, row.result_id, row.version),
			db
				.prepare(
					`UPDATE renewal_observation_results SET state=?,answer=?,valid_days=?,matching_days=?,
				return_pct=?,benchmark_pct=?,reason=?,proof_json=?,reviewed_at=NULL,version=version+1
				WHERE id=? AND version=? AND observation_id IN (SELECT id FROM renewal_observations WHERE status='active')`
				)
				.bind(
					state,
					result.answer === null ? null : String(result.answer),
					result.validDays,
					result.matchingDays,
					result.returnPct,
					bench,
					reason,
					JSON.stringify(result.proof),
					row.result_id,
					row.version
				)
		]);
		advanced += saved?.meta.changes ?? 0;
	}
	return advanced;
}

export async function matureDemoObservation(db: D1Database, owner: string, observationId: string) {
	const observation = await getObservation(db, owner, 'demo', observationId);
	if (!observation) return false;
	for (const result of observation.results) {
		if (result.state !== 'scheduled') continue;
		const dates = exchangeSessions(
			observation.market,
			observation.anchorSession,
			result.dueSession
		)?.map(({ date }) => date);
		if (!dates) continue;
		const scenario = [102, 103, 104, 103, 99, 98];
		const scale = (observation.startClose ?? 102) / 102;
		const values = dates.map((session, index) => ({
			session,
			close: (scenario[index] ?? 98) * scale,
			sma20: 100.1 * scale,
			rvol20: index < 4 ? 1.15 : 0.95,
			rsi14: index < 4 ? 55 : 47
		}));
		const evaluated = evaluateObservation(values, dates, observation.rule);
		await db
			.prepare(
				`UPDATE renewal_observation_results SET state='ready',answer=?,valid_days=?,matching_days=?,
			return_pct=?,benchmark_pct=?,proof_json=?,version=version+1 WHERE id=? AND state='scheduled'`
			)
			.bind(
				evaluated.answer === null ? null : String(evaluated.answer),
				evaluated.validDays,
				evaluated.matchingDays,
				evaluated.returnPct,
				-3,
				JSON.stringify(evaluated.proof),
				result.id
			)
			.run();
	}
	return true;
}
export type { RenewalChange, RenewalReview };

export async function listReady(
	db: D1Database,
	owner: string,
	mode: string
): Promise<RenewalReview[]> {
	const { results } = await db
		.prepare(
			`
		SELECT o.id, o.instrument_id, o.market, o.question_text, r.due_session,
			r.horizon, r.answer, json_extract(o.evidence_json,'$.name') AS name
		FROM renewal_observations o
		JOIN renewal_observation_results r ON r.observation_id=o.id
		WHERE o.owner_key=? AND o.mode=? AND r.state IN ('ready','unavailable')
			AND r.reviewed_at IS NULL
		ORDER BY r.due_session DESC, o.created_at DESC LIMIT 2
	`
		)
		.bind(owner, mode)
		.all<{
			id: string;
			instrument_id: string;
			market: string;
			question_text: string;
			name: string;
			due_session: string;
			horizon: number;
			answer: string | null;
		}>();
	return results.map((row) => ({
		id: row.id,
		name: row.name,
		question: row.question_text,
		dueSession: row.due_session,
		answer: row.answer === null ? null : row.answer === 'true',
		horizon: row.horizon
	}));
}

export async function getObservation(
	db: D1Database,
	owner: string,
	mode: string,
	observationId: string
) {
	if (!/^[0-9a-f-]{36}$/i.test(observationId)) return null;
	const row = await db
		.prepare(
			`
		SELECT o.id,o.instrument_id,o.market,o.anchor_session,o.snapshot_id,o.question_id,
			o.question_text,o.note,o.evidence_json AS evidence,o.version,o.status
		FROM renewal_observations o
		WHERE o.id=? AND o.owner_key=? AND o.mode=?
	`
		)
		.bind(observationId, owner, mode)
		.first<{
			id: string;
			instrument_id: string;
			market: 'JP' | 'US';
			anchor_session: string;
			snapshot_id: string;
			question_id: string;
			question_text: string;
			note: string | null;
			evidence: string | null;
			version: number;
			status: string;
		}>();
	if (!row) return null;
	const { results } = await db
		.prepare(
			`
		SELECT id,horizon,due_session,state,answer,return_pct,benchmark_pct,valid_days,matching_days,reason,proof_json,reviewed_at,version
		FROM renewal_observation_results WHERE observation_id=? ORDER BY horizon
	`
		)
		.bind(row.id)
		.all<{
			id: string;
			horizon: number;
			due_session: string;
			state: 'scheduled' | 'ready' | 'unavailable';
			answer: string | null;
			return_pct: number | null;
			benchmark_pct: number | null;
			valid_days: number;
			matching_days: number;
			reason: string | null;
			proof_json: string | null;
			reviewed_at: number | null;
			version: number;
		}>();
	const evidence = row.evidence ? (JSON.parse(row.evidence) as RenewalChange) : null;
	const companyPath =
		`/companies/${encodeURIComponent(row.instrument_id)}?market=${row.market}&snapshotId=${encodeURIComponent(row.snapshot_id)}&event=${evidence?.id ?? ''}&returnTo=%2Freview#price-analysis` as const;
	return {
		id: row.id,
		instrumentId: row.instrument_id,
		eventId: evidence?.id ?? null,
		evidence,
		startClose: evidence?.currentClose ?? null,
		name: evidence?.name ?? row.instrument_id,
		symbol: evidence?.symbol ?? row.instrument_id,
		market: row.market,
		anchorSession: row.anchor_session,
		question: row.question_text,
		note: row.note,
		rule: row.question_id,
		version: row.version,
		status: row.status,
		evidenceUrl: companyPath,
		results: results.map((result) => ({
			id: result.id,
			horizon: result.horizon,
			dueSession: result.due_session,
			state: result.state,
			answer: result.answer === null ? null : result.answer === 'true' ? 'はい' : 'いいえ',
			returnPct: result.return_pct,
			benchmarkPct: result.benchmark_pct,
			validDays: result.valid_days,
			matchingDays: result.matching_days,
			reason: result.reason,
			proof: result.proof_json
				? (JSON.parse(result.proof_json) as {
						date: string;
						close: number | null;
						answer: boolean | null;
					}[])
				: [],
			reviewed: Boolean(result.reviewed_at),
			version: result.version
		}))
	};
}
