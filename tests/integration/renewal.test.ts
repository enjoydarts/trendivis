import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
	previewNewsImport,
	readRelatedNews,
	storeImportedNews
} from '../../apps/web/src/lib/server/insights/renewal-news.ts';
import { deliverRenewalDigest } from '../../apps/web/src/lib/server/insights/renewal-delivery.ts';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { exchangeSessions } from '@trendivis/providers';
import { demoMarkets } from '../../apps/web/src/lib/server/insights/demo.ts';
import { InsightsSnapshotStore } from '../../apps/web/src/lib/server/insights/snapshot-store.ts';
import { insightsContext, saveCompany } from '../../apps/web/src/lib/server/insights/service.ts';
import {
	acknowledgeRenewalEvent,
	acknowledgeRenewalEvents,
	undoRenewalAcknowledgment,
	advanceRenewalEditions,
	renewalBrief,
	renewalEvent
} from '../../apps/web/src/lib/server/insights/renewal-store.ts';
import {
	createObservation,
	getObservation
} from '../../apps/web/src/lib/server/insights/renewal-observations.ts';

test('completed editions expose exact-session changes, idempotent receipts and owner-scoped observations', async () => {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default { fetch() { return new Response(null); } }',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	try {
		const db = (await runtime.getD1Database('DB')) as unknown as D1Database;
		const history = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
		for (const name of [
			'062_insights_saved.sql',
			'063_insights_snapshots.sql',
			'070_insights_snapshot_catalogs.sql',
			'071_insights_snapshot_security_catalog.sql',
			'083_renewal_briefs.sql',
			'084_renewal_observations.sql',
			'085_renewal_news.sql',
			'086_renewal_delivery.sql'
		]) {
			const sql = await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
			await db.batch(
				sql
					.split(';')
					.map((statement) => statement.trim())
					.filter(Boolean)
					.map((statement) => db.prepare(statement))
			);
		}
		const store = new InsightsSnapshotStore(db, history);
		const service = insightsContext({
			db,
			history,
			insightsMode: 'private',
			authOrigin: new URL('https://fixture.invalid'),
			passkeySession: {}
		});
		const dates = exchangeSessions('JP', '2026-10-01', '2026-11-30')!
			.map(({ date }) => date)
			.slice(-22);
		const sample = [100, 100, 101, ...Array<number>(17).fill(100), 99, 102];
		const chart = dates.map((date, index) => ({ date, close: sample[index]! }));
		const instrument = { ...demoMarkets.JP.companies[0]!, chart };
		const old = {
			...demoMarkets.JP,
			id: 'jp-2026-11-27-old',
			session: dates.at(-2)!,
			cutoff: '2026-11-27T10:00:00Z',
			scope: 'full' as const,
			companies: [
				{
					...instrument,
					chart: chart.slice(0, -1),
					close: 99,
					previousAdjustedClose: 100,
					volumeRatio20: 1
				}
			]
		};
		const newest = {
			...old,
			id: 'jp-2026-11-30-new',
			session: dates.at(-1)!,
			cutoff: '2026-11-30T10:00:00Z',
			companies: [{ ...instrument, close: 102, previousAdjustedClose: 99, volumeRatio20: 2.4 }]
		};
		await store.publish(old);
		await saveCompany(service, {
			market: 'JP',
			instrumentId: instrument.id,
			snapshotId: old.id,
			goals: [],
			memo: 'fixture memo'
		});
		await store.publish(newest);
		assert.equal((await renewalBrief(service, 'ALL')).markets.length, 0);
		await advanceRenewalEditions(db, history);
		await advanceRenewalEditions(db, history);
		const brief = await renewalBrief(service, 'JP');
		assert.equal(brief.markets[0]?.previousSession, '2026-11-27');
		assert.equal(brief.unreadCount, 1);
		assert.equal(brief.saved.length, 2);
		assert.equal(brief.savedCount, 1);
		const event = brief.saved.find((item) => item.rule === 'SMA20_UP')!;
		assert.equal((await renewalEvent(service, event.id))?.threshold, 100.1);
		assert.equal(await acknowledgeRenewalEvent(service, event.id), true);
		assert.equal(await acknowledgeRenewalEvent(service, event.id), false);
		assert.equal((await renewalBrief(service, 'JP')).saved.length, 1);
		const remaining = brief.saved.find((candidate) => candidate.id !== event.id)!;
		const receipt = await acknowledgeRenewalEvents(service, [event.id, remaining.id]);
		assert.ok(receipt);
		assert.equal((await renewalBrief(service, 'JP')).unreadCount, 0);
		assert.equal(
			await undoRenewalAcknowledgment({ ...service, owner: 'different' }, receipt),
			false
		);
		assert.equal(await undoRenewalAcknowledgment(service, receipt), true);
		assert.equal((await renewalBrief(service, 'JP')).saved[0]?.id, remaining.id);

		const news = previewNewsImport(
			JSON.stringify([
				{
					id: 'sample-1',
					title: '決算を発表',
					url: 'https://example.com/report',
					source: '合成新聞',
					publishedAt: '2026-11-30T03:00:00Z',
					observedAt: '2026-11-30T03:05:00Z',
					entities: [{ market: 'JP', instrumentId: instrument.id }],
					summary: null
				}
			]),
			new Date('2026-12-01')
		);
		await storeImportedNews(
			db,
			service.owner,
			news.rows.map(({ item }) => item)
		);
		await storeImportedNews(
			db,
			service.owner,
			news.rows.map(({ item }) => item)
		);
		const query = {
			market: 'JP' as const,
			instrumentId: instrument.id,
			closeAt: '2026-11-30T06:30:00Z',
			now: new Date('2026-12-01')
		};
		const articles = await readRelatedNews(db, service.owner, query);
		assert.equal(articles.length, 1);
		assert.equal(articles[0]?.availableAtDecision, false);
		assert.deepEqual(await readRelatedNews(db, 'different', query), []);
		const request = {
			owner: service.owner,
			mode: service.mode,
			event,
			clientRequestId: event.id,
			horizons: [1, 5, 20]
		};
		const first = await createObservation(db, request);
		assert.ok(first);
		assert.equal((await createObservation(db, request))?.id, first.id);
		assert.equal(await getObservation(db, 'other', 'private', first.id), null);
		assert.equal(await getObservation(db, service.owner, 'demo', first.id), null);
		const observation = await getObservation(db, service.owner, 'private', first.id);
		assert.equal(observation?.results.length, 3);
		assert.equal(observation?.results[1]?.state, 'scheduled');
		assert.equal(
			(await db.prepare('SELECT memo FROM insights_saved_company').first<{ memo: string }>())?.memo,
			'fixture memo'
		);
		let sent = 0;
		const digest = {
			owner: service.owner,
			endpoint: 'fixture:mail',
			slot: '2026-12-01T07:30:00+09:00',
			origin: new URL('https://fixture.invalid'),
			items: [{ topic: 'saved' as const, key: event.id }],
			allowed: async () => true,
			send: async () => {
				sent++;
				throw new Error('delivery acknowledgement lost');
			}
		};
		assert.equal(await deliverRenewalDigest(db, digest), 'disabled');
		assert.equal(await deliverRenewalDigest(db, { ...digest, enabled: true }), 'uncertain');
		assert.equal(
			await deliverRenewalDigest(db, { ...digest, enabled: true, slot: 'next' }),
			'empty'
		);
		assert.equal(sent, 1);
	} finally {
		await runtime.dispose();
	}
});

test('benchmarks precomputed 4,000 JP and 6,000 US records with 10 and 100 saves', async (t) => {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default { fetch() { return new Response(null); } }',
		d1Databases: ['DB'],
		r2Buckets: ['HISTORY']
	});
	try {
		const db = (await runtime.getD1Database('DB')) as unknown as D1Database;
		const history = (await runtime.getR2Bucket('HISTORY')) as unknown as R2Bucket;
		for (const name of [
			'062_insights_saved.sql',
			'063_insights_snapshots.sql',
			'083_renewal_briefs.sql'
		]) {
			const sql = await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
			await db.batch(
				sql
					.split(';')
					.map((statement) => statement.trim())
					.filter(Boolean)
					.map((statement) => db.prepare(statement))
			);
		}
		const service = insightsContext({
			db,
			history,
			insightsMode: 'private',
			authOrigin: new URL('https://fixture.invalid'),
			passkeySession: {}
		});
		for (const [market, total] of [
			['JP', 4000],
			['US', 6000]
		] as const) {
			const session = market === 'JP' ? '2026-12-11' : '2026-12-10';
			const snapshotId = 'fixture-latest-' + market;
			const priorId = 'fixture-prior-' + market;
			const cutoff = session + 'T23:00:00Z';
			for (const [id, date] of [
				[priorId, '2026-12-09'],
				[snapshotId, session]
			]) {
				await db
					.prepare(
						`INSERT INTO insights_snapshots(snapshot_id,mode,market,session,time_zone,scope,source_cutoff,input_sha256,
					company_count,chunk_count,summary_json,status,created_at,updated_at)
					VALUES(?,'private',?,?,'Etc/UTC','full',?,'fixture',?,1,'{}','complete',1,1)`
					)
					.bind(id, market, date, cutoff, total)
					.run();
			}
			await db
				.prepare(
					`INSERT INTO renewal_editions(snapshot_id,market,session,cutoff,input_hash,next_chunk,chunk_count,status,updated_at,summary_json)
				VALUES(?,?,?,?,'fixture',1,1,'complete',1,?)`
				)
				.bind(
					snapshotId,
					market,
					session,
					cutoff,
					JSON.stringify({
						market,
						session,
						snapshotId,
						cutoff,
						total,
						compared: total,
						up: total / 2,
						flat: 0,
						down: total / 2,
						indexReturn: 0,
						scope: 'full'
					})
				)
				.run();
			await db
				.prepare(
					`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?1)
				INSERT INTO renewal_coverage(snapshot_id,instrument_id,change_pct,judged) SELECT ?2,?3||i,i%2,1 FROM n`
				)
				.bind(total, snapshotId, market)
				.run();
			await db
				.prepare(
					`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?1)
				INSERT INTO renewal_events(event_id,snapshot_id,instrument_id,rule_id,evidence,material_hash) SELECT ?2||i,?2,?3||i,'SMA20_UP',
					json_object('id',?2||i,'market',?3,'instrumentId',?3||i,'snapshotId',?2,'session',?4,'rule','SMA20_UP'),?2||i FROM n
			`
				)
				.bind(total / 5, snapshotId, market, session)
				.run();
		}
		for (const count of [10, 100]) {
			await db.prepare(`DELETE FROM insights_saved_company`).run();
			await db
				.prepare(
					`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?1)
				INSERT INTO insights_saved_company (owner_key,mode,market,instrument_id,snapshot_id,goals_json,baseline_json,memo,created_at,updated_at)
				SELECT ?2,'private','JP','JP'||i,'fixture-prior-JP','[]','{}','',1,1 FROM n
			`
				)
				.bind(count, service.owner)
				.run();
			let rows = 0;
			const instrumented = {
				...service,
				db: {
					prepare: db.prepare.bind(db),
					async batch(statements: D1PreparedStatement[]) {
						const result = await db.batch(statements);
						rows = result.reduce((total, item) => total + (item.meta.rows_read ?? 0), 0);
						return result;
					}
				} as D1Database
			};
			const times: number[] = [];
			let bytes = 0;
			for (let i = 0; i <= 30; i++) {
				const started = performance.now();
				const result = await renewalBrief(instrumented, 'ALL');
				times.push(performance.now() - started);
				bytes = Buffer.byteLength(JSON.stringify(result));
				assert.equal(result.savedCount, count);
				assert.equal(result.unreadCount, count);
				assert.equal(result.saved.length, 3);
			}
			const cold = times.shift()!;
			times.sort((a, b) => a - b);
			t.diagnostic(
				`saved=${count} cold=${cold.toFixed(1)}ms p50=${times[14]!.toFixed(1)}ms p95=${times[28]!.toFixed(1)}ms D1_rows=${rows} R2_GET=0 bytes=${bytes}`
			);
			assert.ok(times[28]! < 1000);
		}
	} finally {
		await runtime.dispose();
	}
});
