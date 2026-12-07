import { sha256 } from './artifacts.ts';
import type { WatchlistChunkResultRef } from './watchlist-chunk-results.ts';

const maximumParts = 800;
const maximumMembers = 5;
const maximumFailureReasonLength = 64;
const repairWaveSize = 4;
const digest = /^[a-f0-9]{64}$/;
const scope = "run.source = 'private' AND run.scope = 'watchlist' AND run.market = 'JP'";
const matchingReceipt = `summary.run_key = receipt.run_key AND summary.part_index = receipt.part_index
	AND summary.attempt = receipt.attempt AND summary.artifact_sha256 = receipt.artifact_sha256`;
const completeRows = `EXISTS (
	SELECT 1 FROM watchlist_receipt_instrument_outcomes AS member
	WHERE member.run_key = summary.run_key AND member.part_index = summary.part_index
		AND member.attempt = summary.attempt
	GROUP BY member.run_key, member.part_index, member.attempt
	HAVING count(*) = summary.member_count AND count(member.failure_reason) = summary.failed_count
)`;
const summarized = `EXISTS (
	SELECT 1 FROM watchlist_receipt_outcome_summaries AS summary
	WHERE ${matchingReceipt} AND receipt.failed = (summary.failed_count > 0) AND ${completeRows}
)`;

interface ReceiptOutcomeInput {
	expectedInstrumentIds: readonly string[];
	completedInstrumentIds: readonly string[];
	failures: Readonly<Record<string, string>>;
}

type MissingReceipt = Omit<WatchlistChunkResultRef, 'failed'> & {
	failed: 0 | 1;
	remaining: number;
};

function validateRun(runKey: string, attempt: number) {
	if (!digest.test(runKey) || !Number.isSafeInteger(attempt) || attempt < 1) {
		throw new Error('Invalid watchlist receipt run or attempt');
	}
}

function validateReceipt(runKey: string, receipt: WatchlistChunkResultRef) {
	validateRun(runKey, receipt.attempt);
	if (
		!Number.isSafeInteger(receipt.partIndex) ||
		receipt.partIndex < 0 ||
		receipt.partIndex >= maximumParts ||
		!digest.test(receipt.artifactHash) ||
		typeof receipt.failed !== 'boolean'
	) {
		throw new Error('Invalid watchlist part receipt');
	}
}

function encodeMembers({
	expectedInstrumentIds,
	completedInstrumentIds,
	failures
}: ReceiptOutcomeInput) {
	const expected = new Set(expectedInstrumentIds);
	const completed = new Set(completedInstrumentIds);
	const failed = Object.entries(failures);
	if (
		expected.size !== expectedInstrumentIds.length ||
		expected.size < 1 ||
		expected.size > maximumMembers ||
		expectedInstrumentIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 250) ||
		completed.size !== completedInstrumentIds.length ||
		completed.size + failed.length !== expected.size ||
		completedInstrumentIds.some((id) => !expected.has(id)) ||
		failed.some(
			([id, reason]) =>
				!expected.has(id) ||
				completed.has(id) ||
				typeof reason !== 'string' ||
				!reason.trim() ||
				reason.length > maximumFailureReasonLength
		)
	) {
		throw new Error('Watchlist receipt outcomes do not match the expected part membership');
	}
	const outcomes = [...expected].sort().map((id) => [id, completed.has(id) ? null : failures[id]]);
	return {
		encoded: JSON.stringify(outcomes),
		memberCount: outcomes.length,
		failedCount: failed.length
	};
}

export class WatchlistReceiptOutcomeStore {
	private readonly db: D1Database;

	constructor(db: D1Database) {
		this.db = db;
	}

	async stage(
		runKey: string,
		receipt: WatchlistChunkResultRef,
		input: ReceiptOutcomeInput
	): Promise<void> {
		validateReceipt(runKey, receipt);
		const { encoded, memberCount, failedCount } = encodeMembers(input);
		if (receipt.failed !== failedCount > 0)
			throw new Error('Watchlist receipt failure flag does not match its outcomes');
		const outcomesHash = await sha256(new TextEncoder().encode(encoded));
		const binding = [
			runKey,
			receipt.partIndex,
			receipt.attempt,
			receipt.artifactHash,
			outcomesHash,
			encoded,
			memberCount,
			failedCount
		];
		const matchingMarker = `summary.run_key = ?1 AND summary.part_index = ?2 AND summary.attempt = ?3
			AND summary.artifact_sha256 = ?4 AND summary.outcomes_sha256 = ?5
			AND summary.member_count = ?7 AND summary.failed_count = ?8`;
		const [, , confirmed] = await this.db.batch<{ found: number }>([
			this.db
				.prepare(
					`INSERT INTO watchlist_receipt_outcome_summaries (
				run_key, part_index, attempt, artifact_sha256, outcomes_sha256, member_count, failed_count
			)
			SELECT ?1, ?2, ?3, ?4, ?5, ?7, ?8 FROM analysis_runs AS run
			JOIN watchlist_chunk_results AS receipt ON receipt.run_key = run.run_key AND receipt.part_index = ?2
				AND receipt.attempt = ?3 AND receipt.artifact_sha256 = ?4 AND receipt.failed = (?8 > 0)
			WHERE run.run_key = ?1 AND ${scope} AND run.attempts >= ?3
				AND ?7 = (SELECT count(*) FROM json_each(run.eligible_ids_json) AS eligible
					WHERE eligible.value IN (SELECT json_extract(value, '$[0]') FROM json_each(?6)))
			ON CONFLICT (run_key, part_index, attempt) DO NOTHING`
				)
				.bind(...binding),
			this.db
				.prepare(
					`INSERT INTO watchlist_receipt_instrument_outcomes (
				run_key, part_index, attempt, instrument_id, failure_reason
			)
			SELECT summary.run_key, summary.part_index, summary.attempt,
				json_extract(member.value,'$[0]'), json_extract(member.value,'$[1]')
			FROM watchlist_receipt_outcome_summaries AS summary, json_each(?6) AS member
			WHERE ${matchingMarker}
			ON CONFLICT (run_key, part_index, attempt, instrument_id) DO NOTHING`
				)
				.bind(...binding),
			this.db
				.prepare(
					`SELECT 1 AS found FROM watchlist_receipt_outcome_summaries AS summary
			WHERE ${matchingMarker} AND ${completeRows}
				AND NOT EXISTS (SELECT 1 FROM json_each(?6) AS expected WHERE NOT EXISTS (
					SELECT 1 FROM watchlist_receipt_instrument_outcomes AS member
					WHERE member.run_key = summary.run_key AND member.part_index = summary.part_index
						AND member.attempt = summary.attempt AND member.instrument_id = json_extract(expected.value,'$[0]')
						AND member.failure_reason IS json_extract(expected.value,'$[1]')
				))`
				)
				.bind(...binding)
		]);
		if (!confirmed.results.length)
			throw new Error('Watchlist outcomes do not match the canonical part receipt');
	}

	async has(runKey: string, receipt: WatchlistChunkResultRef): Promise<boolean> {
		validateReceipt(runKey, receipt);
		const found = await this.db
			.prepare(
				`SELECT 1 AS found FROM watchlist_chunk_results AS receipt
			JOIN analysis_runs AS run ON run.run_key = receipt.run_key
			WHERE receipt.run_key = ?1 AND receipt.part_index = ?2 AND receipt.attempt = ?3
				AND receipt.artifact_sha256 = ?4 AND receipt.failed = ?5
				AND ${scope} AND receipt.attempt <= run.attempts AND ${summarized}`
			)
			.bind(
				runKey,
				receipt.partIndex,
				receipt.attempt,
				receipt.artifactHash,
				Number(receipt.failed)
			)
			.first<number>('found');
		return found === 1;
	}

	async missingParts(runKey: string, attempt: number, partCount: number) {
		validateRun(runKey, attempt);
		if (!Number.isSafeInteger(partCount) || partCount < 1 || partCount > maximumParts) {
			throw new Error('Invalid watchlist receipt part count');
		}
		const { results } = await this.db
			.prepare(
				`SELECT receipt.part_index AS partIndex,
			receipt.artifact_sha256 AS artifactHash, receipt.attempt, receipt.failed, count(*) OVER () AS remaining
			FROM watchlist_chunk_results AS receipt JOIN analysis_runs AS run ON run.run_key = receipt.run_key
			WHERE receipt.run_key = ?1 AND receipt.part_index < ?3 AND receipt.attempt <= ?2
				AND run.attempts >= ?2 AND ${scope}
				AND (receipt.failed = 0 OR (receipt.attempt = ?2 AND NOT EXISTS (
					SELECT 1 FROM watchlist_chunk_results AS retained WHERE retained.run_key = receipt.run_key
						AND retained.part_index = receipt.part_index AND retained.failed = 0 AND retained.attempt <= ?2
				)))
				AND NOT ${summarized}
			ORDER BY receipt.part_index LIMIT ?4`
			)
			.bind(runKey, attempt, partCount, repairWaveSize)
			.all<MissingReceipt>();
		const parts: WatchlistChunkResultRef[] = results.map(
			({ partIndex, artifactHash, attempt, failed }) => ({
				partIndex,
				artifactHash,
				attempt,
				failed: failed === 1
			})
		);
		return { parts, remaining: results[0]?.remaining ?? 0 };
	}
}
