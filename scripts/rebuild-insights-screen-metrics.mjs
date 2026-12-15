/* global AbortController */
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { getPlatformProxy } from '../apps/web/node_modules/wrangler/wrangler-dist/cli.js';
import { exchangeCalendarCoverage, exchangeSessions } from '@trendivis/providers';
import { readExchangeCalendarYears } from '../apps/web/src/lib/server/market-calendar-years.ts';
import { rebuiltCompanyMetrics } from '../apps/web/src/lib/server/insights/rebuild-screen-metrics.ts';
import { InsightsSnapshotStore } from '../apps/web/src/lib/server/insights/snapshot-store.ts';
import { UsUniverseStore } from '../apps/web/src/lib/server/insights/us-universe-store.ts';
import { deriveUs52WeekData } from '../apps/web/src/lib/server/insights/us-52-week.ts';

const { values } = parseArgs({
	options: {
		market: { type: 'string' },
		session: { type: 'string' },
		latest: { type: 'boolean' },
		watch: { type: 'boolean' },
		inventory: { type: 'boolean' },
		force: { type: 'boolean' }
	}
});
if (values.market && !['JP', 'US'].includes(values.market))
	throw new Error('Expected --market JP or US');
if (values.session && !/^\d{4}-\d{2}-\d{2}$/.test(values.session))
	throw new Error('Expected --session YYYY-MM-DD');
if (values.latest && values.session) throw new Error('Choose either --latest or --session');
if (values.watch && (values.session || values.force || values.inventory))
	throw new Error(
		'--watch follows latest snapshots and cannot be combined with --session, --force or --inventory'
	);

const proxy = await getPlatformProxy({
	configPath: fileURLToPath(new URL('../apps/web/wrangler.jsonc', import.meta.url)),
	envFiles: [],
	remoteBindings: false,
	persist: { path: fileURLToPath(new URL('../apps/web/.wrangler/state/v3', import.meta.url)) }
});

try {
	if (values.watch) {
		const stop = new AbortController();
		process.once('SIGINT', () => stop.abort());
		process.once('SIGTERM', () => stop.abort());
		console.log('Watching for new local Insights snapshots');
		while (!stop.signal.aborted) {
			try {
				await rebuild(proxy.env);
			} catch (error) {
				console.error(String(error));
			}
			await wait(60_000, undefined, { signal: stop.signal }).catch((error) => {
				if (error.name !== 'AbortError') throw error;
			});
		}
	} else if (await rebuild(proxy.env)) {
		process.exitCode = 1;
	}
} finally {
	await proxy.dispose();
}

async function rebuild({ DB, HISTORY }) {
	const store = new InsightsSnapshotStore(DB, HISTORY);
	const { results: snapshots } = await DB.prepare(
		`SELECT s.snapshot_id AS snapshotId, s.market, s.session, s.company_count AS total,
			s.source_cutoff AS cutoff, s.scope
		FROM insights_snapshots s
		WHERE s.mode = 'private' AND s.status = 'complete'
		AND (?1 IS NULL OR s.market = ?1) AND (?2 IS NULL OR s.session = ?2)
		AND (?3 = 0 OR EXISTS (
			SELECT 1 FROM insights_latest_snapshots l WHERE l.snapshot_id = s.snapshot_id
		))
		ORDER BY s.session DESC, s.sequence DESC`
	)
		.bind(values.market ?? null, values.session ?? null, values.latest || values.watch ? 1 : 0)
		.all();
	if (values.inventory) {
		console.log(JSON.stringify(snapshots, null, '\t'));
	} else {
		const calendarYears = await readExchangeCalendarYears(DB);
		const archiveCutoff = new Date().toISOString();
		const archiveByMarket = new Map();
		let failed = 0;
		for (const entry of snapshots) {
			try {
				const start = new Date(`${entry.session}T00:00:00Z`);
				start.setUTCDate(start.getUTCDate() - 363);
				const from = start.toISOString().slice(0, 10);
				const sourceVersion =
					entry.market === 'JP'
						? ((await DB.prepare(
								`SELECT max(completed_at) AS version FROM market_jquants_completed_scans
						WHERE session_date BETWEEN ? AND ? AND completed_at <= ?`
							)
								.bind(from, entry.session, archiveCutoff)
								.first('version')) ?? undefined)
						: undefined;
				if (
					!values.force &&
					(await store.hasScreenMetricRevision(entry.market, entry.snapshotId, sourceVersion))
				) {
					if (!values.watch) console.log(JSON.stringify({ ...entry, status: 'skipped' }));
					continue;
				}
				const snapshot = await store.get(entry.market, entry.snapshotId);
				if (!snapshot) throw new Error('Snapshot disappeared during rebuild');
				const coverage = exchangeCalendarCoverage(entry.market, calendarYears);
				const sessions =
					exchangeSessions(
						entry.market,
						from < coverage.from ? coverage.from : from,
						entry.session,
						calendarYears
					)?.map(({ date }) => date) ?? [];
				const hasFullCalendar = from >= coverage.from;
				let cachedArchive = archiveByMarket.get(entry.market);
				if (cachedArchive?.session !== entry.session) {
					cachedArchive = {
						session: entry.session,
						inputs: await readArchive(DB, HISTORY, snapshot, sessions, calendarYears, archiveCutoff)
					};
					archiveByMarket.set(entry.market, cachedArchive);
				}
				const archive = cachedArchive.inputs;
				const revision = Object.create(null);
				let high52Week = 0;
				for (const company of snapshot.companies) {
					const updated = rebuiltCompanyMetrics(
						company,
						snapshot.session,
						sessions,
						snapshot.benchmark?.change,
						archive.get(company.id)
					);
					if (!hasFullCalendar) delete updated.high52Week;
					if (Object.keys(updated).length) revision[company.id] = updated;
					if ((company.high52Week ?? updated.high52Week) != null) high52Week++;
				}
				if (
					!(await store.writeScreenMetricRevision(
						entry.market,
						entry.snapshotId,
						revision,
						sourceVersion
					))
				)
					throw new Error('Snapshot disappeared before writing revision');
				console.log(
					JSON.stringify({
						...entry,
						status: 'written',
						updated: Object.keys(revision).length,
						high52Week
					})
				);
			} catch (error) {
				failed++;
				console.error(JSON.stringify({ ...entry, status: 'failed', error: String(error) }));
			}
		}
		return failed;
	}
	return 0;
}

async function readArchive(db, bucket, snapshot, sessions, calendarYears, archiveCutoff) {
	if (sessions.at(-1) !== snapshot.session) return new Map();
	if (snapshot.market === 'JP') {
		const { readJp52WeekArchive } =
			await import('../apps/web/src/lib/server/insights/jp-52-week-archive.ts');
		const { buildJp52WeekInputs } =
			await import('../apps/web/src/lib/server/insights/jp-52-week.ts');
		const { instruments, histories, expectedSessions, calendarWindowComplete } =
			await readJp52WeekArchive(db, bucket, snapshot.session, {
				calendarYears,
				cutoff: archiveCutoff
			});
		return buildJp52WeekInputs(
			instruments,
			histories,
			expectedSessions,
			snapshot.session,
			archiveCutoff,
			calendarWindowComplete
		);
	}
	const archive = new UsUniverseStore(db, bucket);
	const job = await archive.getJob(snapshot.session);
	if (job?.status !== 'complete') return new Map();
	const inputs = new Map();
	for await (const batch of archive.iterateRawCaptureBatches(snapshot.session)) {
		for (const [id, capture] of batch) {
			const companyId = `us:${id}`;
			const { high52Week, latestClose, recentVolumes, recentSplitAdjustedCloses } =
				deriveUs52WeekData({
					session: snapshot.session,
					capture,
					tradingSessions: sessions
				});
			inputs.set(companyId, {
				high52Week,
				latestClose,
				recentVolumes,
				recentCloses: recentSplitAdjustedCloses
			});
		}
	}
	return inputs;
}
