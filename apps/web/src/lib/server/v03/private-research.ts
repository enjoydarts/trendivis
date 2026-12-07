import { sha256 } from './artifacts.ts';
import type { AnalysisSnapshotBucket } from './batch.ts';
import {
	buildPrivateResearchEvidenceInput,
	mockPrivateResearch,
	PRIVATE_RESEARCH_MODEL,
	PRIVATE_RESEARCH_PROMPT_VERSION,
	validatePrivateResearchOutput,
	type PrivateResearchInput
} from './private-research-report.ts';
import { WatchlistPublicationReader } from './watchlist-publication.ts';
import { AnalysisRequestError } from './workspace.ts';

const dailyLimit = 5;
export const PRIVATE_RESEARCH_MONTHLY_MAX = 155;

type ResearchLocale = 'en' | 'ja';

interface UsageRow {
	enabled: number;
	monthly_limit: number;
	daily_used: number;
	monthly_used: number;
}

interface ReviewRow {
	run_key: string;
	instrument_id: string;
	session_date: string;
	strategy_version: string;
	input_hash: string;
	created_at: string;
	availability_version: 1 | null;
	available_at: string | null;
	output_hash: string | null;
	model_id: string;
	prompt_version: string;
	policy_status: 'offline_mock';
	input_json: string;
	output_en_json: string;
	output_ja_json: string;
	token_count: 0;
	cost_microusd: 0;
}

function decodeReview(row: ReviewRow, locale: ResearchLocale) {
	const input = JSON.parse(row.input_json) as PrivateResearchInput;
	const output = JSON.parse(locale === 'ja' ? row.output_ja_json : row.output_en_json) as unknown;
	return {
		runKey: row.run_key,
		instrumentId: row.instrument_id,
		session: row.session_date,
		source: input.provider,
		createdAt: row.created_at,
		availableAt: row.available_at,
		inputHash: row.input_hash,
		modelId: row.model_id,
		promptVersion: row.prompt_version,
		policy: row.policy_status,
		output: validatePrivateResearchOutput(output, input.evidence),
		evidence: input.evidence,
		tokenCount: row.token_count,
		costMicrousd: row.cost_microusd
	};
}

export type PrivateResearchReview = ReturnType<typeof decodeReview>;

export class PrivateResearchWorkspace {
	private readonly db: D1Database;
	private readonly publications: WatchlistPublicationReader;
	private readonly now: () => Date;
	private readonly useDatabaseClock: boolean;

	constructor(db: D1Database, bucket: AnalysisSnapshotBucket, options: { now?: () => Date } = {}) {
		this.db = db;
		this.publications = new WatchlistPublicationReader(db, bucket);
		this.now = options.now ?? (() => new Date());
		this.useDatabaseClock = options.now === undefined;
	}

	async setEnabled(enabled: boolean, monthlyLimit?: number) {
		if (
			monthlyLimit !== undefined &&
			(!Number.isSafeInteger(monthlyLimit) ||
				monthlyLimit < 1 ||
				monthlyLimit > PRIVATE_RESEARCH_MONTHLY_MAX)
		) {
			throw new AnalysisRequestError(400, 'invalid_research', 'Invalid monthly review limit');
		}
		const saved = await this.db
			.prepare(
				`UPDATE private_research_policy SET enabled = ?, monthly_limit = COALESCE(?, monthly_limit)
				WHERE id = 1 RETURNING id`
			)
			.bind(Number(enabled), monthlyLimit ?? null)
			.first<number>('id');
		if (saved !== 1) throw new Error('Private research policy is unavailable');
	}

	private usage(day: string) {
		const month = day.slice(0, 7);
		return this.db
			.prepare(
				`SELECT enabled, monthly_limit,
				  (SELECT COUNT(*) FROM private_research_reviews WHERE research_day = ?1) AS daily_used,
				  (SELECT COUNT(*) FROM private_research_reviews WHERE research_day BETWEEN ?2 AND ?3) AS monthly_used
				FROM private_research_policy WHERE id = 1`
			)
			.bind(day, `${month}-01`, `${month}-31`);
	}

	async overview(runKey: string | null, locale: ResearchLocale, instrumentId?: string | null) {
		const day = this.now().toISOString().slice(0, 10);
		const [totals, reports] = await this.db.batch<UsageRow | ReviewRow>([
			this.usage(day),
			this.db
				.prepare(
					`SELECT * FROM private_research_reviews WHERE run_key = ?
					ORDER BY created_at DESC, instrument_id`
				)
				.bind(runKey)
		]);
		const usage = totals.results[0] as UsageRow | undefined;
		if (!usage) throw new Error('Private research policy is unavailable');
		const reviews = reports.results as ReviewRow[];
		const report = instrumentId
			? reviews.find((row) => row.instrument_id === instrumentId)
			: reviews[0];
		return {
			enabled: usage.enabled === 1,
			usage: { day, used: usage.daily_used, limit: dailyLimit },
			monthlyUsage: {
				month: day.slice(0, 7),
				used: usage.monthly_used,
				limit: usage.monthly_limit
			},
			reviewedInstrumentIds: reviews.map((row) => row.instrument_id),
			pendingAvailabilityInstrumentIds: reviews
				.filter(
					({ availability_version, available_at }) =>
						availability_version === 1 && available_at === null
				)
				.map(({ instrument_id }) => instrument_id),
			report: report ? decodeReview(report, locale) : null
		};
	}

	private async publishedWatchlist(runKey: string) {
		const pinned = await this.publications.open({ runKey });
		if (
			!pinned ||
			pinned.run.market !== 'JP' ||
			pinned.run.status !== 'complete' ||
			!pinned.run.publishedAt ||
			pinned.run.runKey !== runKey
		)
			return null;
		return pinned;
	}

	private async attestAvailability(saved: ReviewRow): Promise<string | null> {
		if (saved.availability_version !== 1 || saved.available_at !== null) return saved.available_at;
		// The earlier batch has committed, so the report is already readable at this timestamp.
		const clock = this.now().toISOString();
		const availableAt = this.useDatabaseClock
			? "max(?7, created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
			: 'max(?7, created_at)';
		const exactReview = `run_key = ?1 AND instrument_id = ?2 AND session_date = ?3
			AND strategy_version = ?4 AND input_hash = ?5 AND output_hash = ?6 AND availability_version = 1`;
		const identity = [
			saved.run_key,
			saved.instrument_id,
			saved.session_date,
			saved.strategy_version,
			saved.input_hash,
			saved.output_hash
		];
		const [, lookup] = await this.db.batch<Pick<ReviewRow, 'available_at'>>([
			this.db
				.prepare(
					`UPDATE private_research_reviews SET available_at = ${availableAt}
					WHERE ${exactReview} AND available_at IS NULL`
				)
				.bind(...identity, clock),
			this.db
				.prepare(`SELECT available_at FROM private_research_reviews WHERE ${exactReview}`)
				.bind(...identity)
		]);
		const verified = lookup.results[0]?.available_at;
		if (!verified) throw new Error('Committed research availability is unavailable');
		return verified;
	}

	async review(runKey: string, instrumentId: string, locale: ResearchLocale = 'en') {
		const enabled = await this.db
			.prepare('SELECT enabled FROM private_research_policy WHERE id = 1')
			.first<number>('enabled');
		if (enabled !== 1)
			throw new AnalysisRequestError(403, 'research_disabled', 'Mock research is disabled');
		const pinned = await this.publishedWatchlist(runKey);
		if (!pinned) {
			throw new AnalysisRequestError(
				404,
				'research_publication',
				'Published watchlist analysis was not found'
			);
		}
		const { run, header } = pinned;
		const input = header.researchCandidateIds.includes(instrumentId)
			? buildPrivateResearchEvidenceInput(
					run,
					header,
					await pinned.evidence(instrumentId),
					instrumentId
				)
			: null;
		if (!input)
			throw new AnalysisRequestError(
				422,
				'research_candidate',
				'Candidate is ineligible for review'
			);

		const inputJson = JSON.stringify(input);
		const inputHash = await sha256(
			new TextEncoder().encode(
				JSON.stringify([PRIVATE_RESEARCH_MODEL, PRIVATE_RESEARCH_PROMPT_VERSION, input])
			)
		);
		const outputEn = validatePrivateResearchOutput(
			mockPrivateResearch(input, 'en'),
			input.evidence
		);
		const outputJa = validatePrivateResearchOutput(
			mockPrivateResearch(input, 'ja'),
			input.evidence
		);
		const createdAt = this.now().toISOString();
		const day = createdAt.slice(0, 10);
		const month = day.slice(0, 7);
		const outputHash = await sha256(new TextEncoder().encode(JSON.stringify([outputEn, outputJa])));

		// The deterministic mock has no external cost. Commit the usable report and its quota together.
		const [, lookup, totals] = await this.db.batch<ReviewRow | UsageRow>([
			this.db
				.prepare(
					`INSERT INTO private_research_reviews (run_key, instrument_id, market, session_date,
						strategy_version, input_hash, research_day, created_at, model_id, prompt_version,
						input_json, output_en_json, output_ja_json, availability_version, output_hash)
						SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 1, ?19
					FROM private_research_policy AS policy WHERE policy.id = 1 AND policy.enabled = 1
					  AND (SELECT COUNT(*) FROM private_research_reviews WHERE research_day = ?7) < ?14
					  AND (SELECT COUNT(*) FROM private_research_reviews WHERE research_day BETWEEN ?15 AND ?16) < policy.monthly_limit
					  AND EXISTS (SELECT 1 FROM analysis_runs WHERE run_key = ?1 AND source = 'private'
					    AND scope = 'watchlist' AND market = ?3 AND session_date = ?4 AND strategy_version = ?5
					    AND status = 'complete' AND published_at = ?17 AND input_manifest_hash = ?18)
					ON CONFLICT (instrument_id, session_date, strategy_version) DO NOTHING`
				)
				.bind(
					runKey,
					instrumentId,
					run.market,
					run.sessionDate,
					run.strategyVersion,
					inputHash,
					day,
					createdAt,
					PRIVATE_RESEARCH_MODEL,
					PRIVATE_RESEARCH_PROMPT_VERSION,
					inputJson,
					JSON.stringify(outputEn),
					JSON.stringify(outputJa),
					dailyLimit,
					`${month}-01`,
					`${month}-31`,
					run.publishedAt,
					run.inputManifestHash,
					outputHash
				),
			this.db
				.prepare(
					`SELECT * FROM private_research_reviews
					WHERE instrument_id = ? AND session_date = ? AND strategy_version = ?`
				)
				.bind(instrumentId, run.sessionDate, run.strategyVersion),
			this.usage(day)
		]);
		const usage = totals.results[0] as UsageRow | undefined;
		if (usage?.enabled !== 1)
			throw new AnalysisRequestError(403, 'research_disabled', 'Mock research is disabled');
		const saved = lookup.results[0] as ReviewRow | undefined;
		if (saved) {
			if (saved.run_key !== runKey || saved.input_hash !== inputHash) {
				throw new AnalysisRequestError(
					409,
					'research_revision',
					'A different analysis revision already has a review'
				);
			}
			const availableAt = await this.attestAvailability(saved);
			return decodeReview({ ...saved, available_at: availableAt }, locale);
		}
		if (usage.daily_used >= dailyLimit) {
			throw new AnalysisRequestError(429, 'research_quota', 'Daily mock review limit reached');
		}
		if (usage.monthly_used >= usage.monthly_limit) {
			throw new AnalysisRequestError(
				429,
				'research_monthly_quota',
				'Monthly mock review limit reached'
			);
		}
		throw new AnalysisRequestError(
			404,
			'research_publication',
			'Published watchlist analysis was not found'
		);
	}
}
