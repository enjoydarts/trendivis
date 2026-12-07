import type { Market } from '@trendivis/contracts';
import { ANALYSIS_PREFIX } from './artifacts.ts';
import type { AnalysisSnapshotBucket } from './batch.ts';

export interface PrivateRunArtifactIdentity {
	runKey: string;
	market: Market;
	scope: 'default' | 'watchlist';
	sessionDate: string;
}

interface WritableRun {
	market: Market;
	scope: PrivateRunArtifactIdentity['scope'];
	session_date: string;
	covered: 0 | 1;
}

const digest = /^[0-9a-f]{64}$/;
const session = /^\d{4}-\d{2}-\d{2}$/;
const snapshotFilename = /^[0-9a-f]{64}\.json$/;
const compressedFilename = /^[0-9a-f]{64}\.json\.gz$/;

export function privateRunOwnsArtifact(
	key: string,
	{ runKey, market, scope, sessionDate }: PrivateRunArtifactIdentity
): boolean {
	if (
		digest.exec(runKey)?.[0] !== runKey ||
		session.exec(sessionDate)?.[0] !== sessionDate ||
		(scope !== 'default' && scope !== 'watchlist') ||
		(market !== 'JP' && market !== 'US') ||
		(scope === 'watchlist' && market !== 'JP')
	) {
		return false;
	}
	const scopePath = scope === 'watchlist' ? 'private/watchlist' : 'private';
	const snapshot = `analysis/v1/${scopePath}/staged/${market}/${sessionDate}/${runKey}/`;
	if (key.startsWith(snapshot))
		return snapshotFilename.exec(key.slice(snapshot.length))?.[0] === key.slice(snapshot.length);

	for (const kind of ['features', 'chunks', 'ranked-parts']) {
		if (scope === 'default' && kind !== 'features') break;
		const prefix = `${ANALYSIS_PREFIX}${scopePath}/${kind}/${runKey}/`;
		if (!key.startsWith(prefix)) continue;
		const [first, second, ...other] = key.slice(prefix.length).split('/');
		if (second === undefined)
			return kind === 'features' && compressedFilename.exec(first)?.[0] === first;
		return (
			scope === 'watchlist' &&
			other.length === 0 &&
			/^(0|[1-9][0-9]{0,2})$/.exec(first)?.[0] === first &&
			Number(first) <= 799 &&
			compressedFilename.exec(second)?.[0] === second
		);
	}
	return false;
}

export class PrivateRunArtifactLeaseError extends Error {
	constructor() {
		super('Private analysis run no longer owns the artifact write');
	}
}

async function writeForRun<T>(
	db: D1Database,
	runKey: string,
	leaseToken: string,
	key: string,
	write: () => Promise<T>,
	now?: () => number
): Promise<T> {
	const clock =
		now === undefined || now === Date.now ? "max(?3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))" : '?3';
	const writable = `r.run_key = ?1 AND r.lease_token = ?2 AND r.source = 'private'
		AND r.status = 'active' AND r.lease_expires_at > ${clock}`;
	const run = await db
		.prepare(
			`SELECT r.market, r.scope, r.session_date, c.run_key IS NOT NULL AS covered
			FROM analysis_runs AS r LEFT JOIN private_analysis_artifact_coverage AS c USING (run_key)
			WHERE ${writable}`
		)
		.bind(runKey, leaseToken, new Date((now ?? Date.now)()).toISOString())
		.first<WritableRun>();
	if (!run) throw new PrivateRunArtifactLeaseError();
	if (
		!privateRunOwnsArtifact(key, {
			runKey,
			market: run.market,
			scope: run.scope,
			sessionDate: run.session_date
		})
	)
		throw new Error('Invalid private run-owned artifact key');
	if (!run.covered) return write();

	const writeId = crypto.randomUUID();
	const registered = await db
		.prepare(
			`INSERT INTO private_analysis_artifact_intents (run_key, artifact_key, write_id)
			 SELECT r.run_key, ?4, ?5 FROM analysis_runs AS r
			 JOIN private_analysis_artifact_coverage USING (run_key) WHERE ${writable}`
		)
		.bind(runKey, leaseToken, new Date((now ?? Date.now)()).toISOString(), key, writeId)
		.run();
	if (registered.meta.changes !== 1) throw new PrivateRunArtifactLeaseError();

	// Only a fulfilled request establishes that the bucket has finished handling this write.
	const result = await write();
	await db
		.prepare(
			`UPDATE private_analysis_artifact_intents
			 SET settled_at = max(issued_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
			 WHERE run_key = ?1 AND artifact_key = ?2 AND write_id = ?3 AND settled_at IS NULL`
		)
		.bind(runKey, key, writeId)
		.run();
	return result;
}

export function privateRunArtifactBucket<T extends Pick<AnalysisSnapshotBucket, 'put'>>(
	db: D1Database,
	bucket: T,
	runKey: string,
	leaseToken: string,
	now?: () => number
): T {
	const put = async (...[key, value, options]: Parameters<T['put']>) => {
		// Keep every admitted writer create-only so an exact-key cleanup guard can fence delayed puts.
		if (options?.onlyIf?.etagDoesNotMatch !== '*')
			throw new Error('Private run artifacts must use create-only writes');
		return writeForRun(db, runKey, leaseToken, key, () => bucket.put(key, value, options), now);
	};
	return new Proxy(bucket, {
		get(target, property) {
			if (property === 'put') return put;
			const value = Reflect.get(target, property, target);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
}
