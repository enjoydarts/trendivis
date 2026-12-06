import type { Market } from '@trendivis/contracts';

const REVIEW_LIMIT = 5;
const MODEL = 'synthetic-review-v1';
const PROMPT_VERSION = 'evidence-v1';

export interface ResearchEvidence {
	id: string;
	value: number;
}

export interface ResearchRequest {
	runKey: string;
	market: Market;
	instrumentId: string;
	session: string;
	strategyVersion: string;
	asOf: string;
	eligible: boolean;
	synthetic: boolean;
	researchEnabled: boolean;
	evidence: ResearchEvidence[];
}

export interface ResearchOutput {
	assessment: 'mixed' | 'insufficient';
	summary: 'synthetic_review' | 'insufficient_evidence';
	claims: {
		kind: 'fact' | 'inference';
		textKey: 'observed_feature' | 'direction_uncertain';
		evidenceIds: string[];
	}[];
}

interface ResearchRow {
	review_key: string;
	run_key: string;
	instrument_id: string;
	model_id: string;
	prompt_version: string;
	status: 'reserved' | 'complete' | 'failed';
	created_at: string;
	available_at: string | null;
	output_json: string | null;
	simulated_tokens: number;
	input_hash: string;
}

export interface ResearchReview {
	reviewKey: string;
	runKey: string;
	instrumentId: string;
	modelId: string;
	promptVersion: string;
	status: ResearchRow['status'];
	createdAt: string;
	availableAt: string | null;
	output: ResearchOutput | null;
	simulatedTokens: number;
}

export class ResearchError extends Error {
	readonly code: string;
	readonly status: number;

	constructor(code: string, message: string, status = 400) {
		super(message);
		this.code = code;
		this.status = status;
	}
}

export function validateResearchOutput(
	value: unknown,
	evidence: ResearchEvidence[]
): ResearchOutput {
	if (!value || typeof value !== 'object')
		throw new ResearchError('invalid_research', 'Invalid output');
	const output = value as Partial<ResearchOutput>;
	if (
		!['mixed', 'insufficient'].includes(output.assessment ?? '') ||
		!['synthetic_review', 'insufficient_evidence'].includes(output.summary ?? '') ||
		!Array.isArray(output.claims) ||
		output.claims.length > 8
	)
		throw new ResearchError('invalid_research', 'Invalid output fields');
	const allowed = new Set(evidence.map(({ id }) => id));
	const claims = output.claims.map((claim) => {
		if (
			!claim ||
			(claim.kind === 'fact'
				? claim.textKey !== 'observed_feature'
				: claim.kind !== 'inference' || claim.textKey !== 'direction_uncertain') ||
			!Array.isArray(claim.evidenceIds) ||
			claim.evidenceIds.length > 8 ||
			(claim.kind === 'fact' && !claim.evidenceIds.length) ||
			claim.evidenceIds.some((id) => !allowed.has(id))
		)
			throw new ResearchError('invalid_evidence', 'Claim refers to unavailable evidence');
		return { kind: claim.kind, textKey: claim.textKey, evidenceIds: [...claim.evidenceIds] };
	});
	return {
		assessment: output.assessment!,
		summary: output.summary!,
		claims
	};
}

export function mockResearch(evidence: ResearchEvidence[]): ResearchOutput {
	return validateResearchOutput(
		{
			assessment: evidence.length ? 'mixed' : 'insufficient',
			summary: evidence.length ? 'synthetic_review' : 'insufficient_evidence',
			claims: [
				...evidence
					.slice(0, 4)
					.map(({ id }) => ({ kind: 'fact', textKey: 'observed_feature', evidenceIds: [id] })),
				{ kind: 'inference', textKey: 'direction_uncertain', evidenceIds: [] }
			]
		},
		evidence
	);
}

function decode(row: ResearchRow): ResearchReview {
	return {
		reviewKey: row.review_key,
		runKey: row.run_key,
		instrumentId: row.instrument_id,
		modelId: row.model_id,
		promptVersion: row.prompt_version,
		status: row.status,
		createdAt: row.created_at,
		availableAt: row.available_at,
		output: row.output_json ? (JSON.parse(row.output_json) as ResearchOutput) : null,
		simulatedTokens: row.simulated_tokens
	};
}

type ResearchDatabase = Pick<D1Database, 'prepare'>;

export class FixtureResearchStore {
	readonly now: () => Date;
	private readonly db: ResearchDatabase;

	constructor(db: ResearchDatabase, options: { now?: () => Date } = {}) {
		this.db = db;
		this.now = options.now ?? (() => new Date());
	}

	async usage() {
		const day = this.now().toISOString().slice(0, 10);
		const count = await this.db
			.prepare('SELECT COUNT(*) AS used FROM analysis_research WHERE research_day = ?')
			.bind(day)
			.first<number>('used');
		return { day, used: count ?? 0, limit: REVIEW_LIMIT, costMicrousd: 0 };
	}

	async get(runKey: string, instrumentId: string): Promise<ResearchReview | null> {
		const row = await this.db
			.prepare('SELECT * FROM analysis_research WHERE run_key = ? AND instrument_id = ?')
			.bind(runKey, instrumentId)
			.first<ResearchRow>();
		return row ? decode(row) : null;
	}

	async list(runKey: string): Promise<ResearchReview[]> {
		const { results } = await this.db
			.prepare('SELECT * FROM analysis_research WHERE run_key = ?')
			.bind(runKey)
			.all<ResearchRow>();
		return results.map(decode);
	}

	async review(request: ResearchRequest): Promise<ResearchReview> {
		if (!request.researchEnabled)
			throw new ResearchError('research_disabled', 'Research is disabled', 403);
		if (!request.synthetic)
			throw new ResearchError(
				'external_transfer_disabled',
				'External model transfer is disabled',
				403
			);
		if (!request.eligible)
			throw new ResearchError('candidate_ineligible', 'Candidate is ineligible for review', 422);
		const evidence = request.evidence
			.filter(({ id, value }) => /^[\w:.-]{1,100}$/.test(id) && Number.isFinite(value))
			.sort((a, b) => a.id.localeCompare(b.id))
			.slice(0, 24);
		const bytes = new TextEncoder().encode(
			JSON.stringify([request.asOf, evidence, MODEL, PROMPT_VERSION])
		);
		const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (v) =>
			v.toString(16).padStart(2, '0')
		).join('');
		const reviewKey = [request.instrumentId, request.session, request.strategyVersion]
			.map(encodeURIComponent)
			.join(':');
		const timestamp = this.now().toISOString();
		const day = timestamp.slice(0, 10);
		const reserved = await this.db
			.prepare(
				`
			INSERT INTO analysis_research (
				review_key, run_key, market, instrument_id, session_date, strategy_version,
				input_hash, research_day, model_id, prompt_version, status, created_at
			)
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?
			WHERE (SELECT COUNT(*) FROM analysis_research WHERE research_day = ?) < ?
			ON CONFLICT DO NOTHING RETURNING review_key
		`
			)
			.bind(
				reviewKey,
				request.runKey,
				request.market,
				request.instrumentId,
				request.session,
				request.strategyVersion,
				hash,
				day,
				MODEL,
				PROMPT_VERSION,
				timestamp,
				day,
				REVIEW_LIMIT
			)
			.first<string>('review_key');
		if (reserved) {
			try {
				const output = mockResearch(evidence);
				await this.db
					.prepare(
						`UPDATE analysis_research SET status = 'complete', output_json = ?,
					simulated_tokens = ?, available_at = ? WHERE review_key = ?`
					)
					.bind(
						JSON.stringify(output),
						Math.ceil(bytes.byteLength / 4),
						this.now().toISOString(),
						reviewKey
					)
					.run();
			} catch {
				await this.db
					.prepare("UPDATE analysis_research SET status = 'failed' WHERE review_key = ?")
					.bind(reviewKey)
					.run();
			}
		}
		const row = await this.db
			.prepare('SELECT * FROM analysis_research WHERE review_key = ?')
			.bind(reviewKey)
			.first<ResearchRow>();
		if (!row) throw new ResearchError('research_quota', 'Daily review quota reached', 429);
		if (row.input_hash !== hash || row.run_key !== request.runKey) {
			throw new ResearchError(
				'research_revision',
				'A review is already reserved for another input revision',
				409
			);
		}
		return decode(row);
	}
}
