import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import {
	findLatestSnapshotForSecurity,
	indexSnapshotSecurities
} from '../../apps/web/src/lib/server/insights/snapshot-security-catalog.ts';

test('security catalog indexes only complete matching snapshots and chooses the latest capture', async () => {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {}',
		d1Databases: ['DB']
	});
	try {
		const db = await runtime.getD1Database('DB');
		for (const migration of [
			'063_insights_snapshots.sql',
			'071_insights_snapshot_security_catalog.sql'
		]) {
			const sql = await readFile(new URL(`../../migrations/${migration}`, import.meta.url), 'utf8');
			await db.batch(
				sql
					.split(';')
					.map((part) => part.trim())
					.filter(Boolean)
					.map((part) => db.prepare(part))
			);
		}
		const insert = async (
			id: string,
			session: string,
			cutoff: string,
			status: 'building' | 'complete'
		) =>
			await db
				.prepare(
					`INSERT INTO insights_snapshots (snapshot_id,mode,market,session,time_zone,source_cutoff,
			input_sha256,company_count,chunk_count,summary_json,status,created_at,updated_at,completed_at)
			VALUES (?,'private','US',?,'America/New_York',?,'digest',1,1,'{}',?,1,1,?)`
				)
				.bind(id, session, cutoff, status, status === 'complete' ? 1 : null)
				.run();
		const makeSnapshot = (id: string, session: string) => ({
			id,
			market: 'US' as const,
			session,
			companies: [{ id: 'us:stable-security' }]
		});
		await insert('old', '2026-12-10', '2026-12-10T22:00:00Z', 'complete');
		await insert('new-building', '2026-12-11', '2026-12-11T22:00:00Z', 'building');
		assert.equal(
			await indexSnapshotSecurities(db, makeSnapshot('new-building', '2026-12-11')),
			false
		);
		await insert('new', '2026-12-11', '2026-12-11T22:00:00Z', 'complete');
		assert.equal(await indexSnapshotSecurities(db, makeSnapshot('old', '2026-12-10')), true);
		assert.equal(await indexSnapshotSecurities(db, makeSnapshot('new', '2026-12-11')), true);
		assert.equal(await findLatestSnapshotForSecurity(db, 'US', 'us:stable-security'), 'new');
		assert.equal(await findLatestSnapshotForSecurity(db, 'JP', 'us:stable-security'), null);
	} finally {
		await runtime.dispose();
	}
});
