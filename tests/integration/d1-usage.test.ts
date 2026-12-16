import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import { createD1Usage, withD1Usage } from '../../apps/web/src/lib/server/d1-usage.ts';

test('D1 telemetry accounts for bound statements, first and atomic batches without extra writes', async (t) => {
	const runtime = new Miniflare({
		modules: true,
		script: 'export default {}',
		d1Databases: ['DB']
	});
	t.after(() => runtime.dispose());
	const database = await runtime.getD1Database('DB');
	const events: AnalyticsEngineDataPoint[] = [];
	const dataset: AnalyticsEngineDataset = {
		writeDataPoint(event) {
			if (event) events.push(event);
		}
	};
	await database.prepare('CREATE TABLE prices(id INTEGER PRIMARY KEY, price REAL)').run();
	const { db, flush } = createD1Usage(database, dataset, 'web');
	const insert = db.prepare('INSERT INTO prices VALUES(?,?)');
	await db.batch([insert.bind(1, 99), insert.bind(2, 101)]);
	const price = db.prepare('SELECT price FROM prices WHERE id=?');
	assert.equal(await price.bind(2).first('price'), 101);
	assert.deepEqual(await price.bind(1).first(), { price: 99 });
	assert.equal(await price.bind(3).first(), null);
	await assert.rejects(price.bind(2).first('unknown'), /D1_COLUMN_NOTFOUND/);
	assert.deepEqual((await price.bind(1).all()).results, [{ price: 99 }]);
	assert.equal(events.length, 0);
	flush();
	flush();
	assert.equal(events.length, 2);
	const insertStats = events.find((event) => event.blobs?.[1] === 'insert.prices')?.doubles;
	const readStats = events.find((event) => event.blobs?.[1] === 'select.prices')?.doubles;
	assert.equal(insertStats?.[1], 2);
	assert.equal(insertStats?.[3], 2);
	const nativeReads = await Promise.all(
		[2, 1, 3, 2, 1].map((id) =>
			database.prepare('SELECT price FROM prices WHERE id=?').bind(id).all()
		)
	);
	assert.equal(
		readStats?.[0],
		nativeReads.reduce((sum, result) => sum + result.meta.rows_read, 0)
	);
	assert.equal(readStats?.[1], 0);
	assert.equal(readStats?.[3], 5);
	assert.equal(readStats?.[4], 0);
	assert.ok(readStats && readStats[2]! >= 0);
	await assert.rejects(
		withD1Usage({ DB: database, D1_USAGE: dataset }, 'daily.us', (env) =>
			env.DB.batch([
				env.DB.prepare('INSERT INTO prices VALUES(3,102)'),
				env.DB.prepare('INSERT INTO prices VALUES(2,103)')
			])
		)
	);
	assert.equal(await database.prepare('SELECT COUNT(*) AS n FROM prices').first('n'), 2);
	assert.equal(events.at(-1)?.blobs?.[1], 'batch.failed');
});
