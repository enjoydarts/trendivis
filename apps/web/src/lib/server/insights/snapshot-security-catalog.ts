import type { InsightsCompany, InsightsMarket, InsightsSnapshot } from '@trendivis/contracts';

type SnapshotRow = {
	market: InsightsMarket;
	session: string;
	company_count: number;
	status: 'building' | 'complete' | 'deleting';
};

const batchSize = 400;
type SnapshotSecurityIndexInput = Pick<InsightsSnapshot, 'id' | 'market' | 'session'> & {
	companies: readonly Pick<InsightsCompany, 'id'>[];
};

/** Register IDs from an already verified, complete snapshot without storing mutable identities. */
export async function indexSnapshotSecurities(
	db: D1Database,
	snapshot: SnapshotSecurityIndexInput
): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT market,session,company_count,status FROM insights_snapshots WHERE snapshot_id=?`
		)
		.bind(snapshot.id)
		.first<SnapshotRow>();
	if (!row || row.status !== 'complete') return false;
	if (
		row.market !== snapshot.market ||
		row.session !== snapshot.session ||
		row.company_count !== snapshot.companies.length
	)
		throw new Error('Verified snapshot does not match its security catalog row');
	const ids = snapshot.companies.map(({ id }) => id);
	if (ids.some((id) => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length)
		throw new Error('Verified snapshot contains invalid security IDs');
	for (let offset = 0; offset < ids.length; offset += batchSize) {
		const chunk = ids.slice(offset, offset + batchSize);
		await db
			.prepare(
				`INSERT OR IGNORE INTO insights_snapshot_security_catalog (snapshot_id,market,instrument_id,session)
				SELECT ?,?,value,? FROM json_each(?) WHERE type='text' AND EXISTS (SELECT 1 FROM insights_snapshots
				WHERE snapshot_id=? AND status='complete' AND market=? AND session=? AND company_count=?)
				`
			)
			.bind(
				snapshot.id,
				snapshot.market,
				snapshot.session,
				JSON.stringify(chunk),
				snapshot.id,
				snapshot.market,
				snapshot.session,
				ids.length
			)
			.run();
	}
	const count = await db
		.prepare('SELECT COUNT(*) AS count FROM insights_snapshot_security_catalog WHERE snapshot_id=?')
		.bind(snapshot.id)
		.first<{ count: number }>();
	if ((count?.count ?? 0) !== ids.length)
		throw new Error('Snapshot security catalog registration is incomplete');
	return true;
}

export async function findLatestSnapshotForSecurity(
	db: D1Database,
	market: InsightsMarket,
	instrumentId: string
): Promise<string | null> {
	if (!instrumentId || instrumentId.length > 200) return null;
	const row = await db
		.prepare(
			`SELECT catalog.snapshot_id AS snapshotId FROM insights_snapshot_security_catalog AS catalog
			JOIN insights_snapshots AS snapshot ON snapshot.snapshot_id=catalog.snapshot_id
			WHERE catalog.market=? AND catalog.instrument_id=? AND snapshot.market=catalog.market
			AND snapshot.session=catalog.session AND snapshot.status='complete'
			ORDER BY catalog.session DESC,snapshot.source_cutoff DESC,snapshot.sequence DESC LIMIT 1`
		)
		.bind(market, instrumentId)
		.first<{ snapshotId: string }>();
	return row?.snapshotId ?? null;
}
