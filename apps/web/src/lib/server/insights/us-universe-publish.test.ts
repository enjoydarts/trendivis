import assert from 'node:assert/strict';
import test from 'node:test';
import { uniqueUsUniverseRows } from './us-universe-publish.ts';
import type { UsUniverseRecentRow } from './us-universe-store.ts';

function row(
	symbol: string,
	securityId: string,
	bars: UsUniverseRecentRow['bars'],
	hasData = false
): UsUniverseRecentRow {
	return {
		symbol,
		securityId,
		name: symbol,
		venue: symbol.startsWith('N') ? 'Nasdaq' : 'NYSE',
		identity: `isin:${securityId}`,
		hasData,
		bars,
		splits: []
	};
}

test('US publication collapses stable-ID aliases preferring target-session data, then recency', () => {
	const selected = uniqueUsUniverseRows(
		[
			row('ALIAS', 'shared', [{ date: '2026-12-10', close: 20, volume: 10 }], false),
			row('ZCURR', 'shared', [{ date: '2026-12-11', close: 21, volume: 10 }], true),
			row('OLDER', 'stale', [{ date: '2026-12-09', close: 8, volume: 10 }], false),
			row('NEWER', 'stale', [{ date: '2026-12-10', close: 9, volume: 10 }], false),
			row('TIE-B', 'tie', [{ date: '2026-12-11', close: 3, volume: 5 }], true),
			row('TIE-A', 'tie', [{ date: '2026-12-11', close: 3, volume: 5 }], true)
		],
		'2026-12-11'
	);
	assert.deepEqual(
		selected.map(({ securityId, symbol }) => [securityId, symbol]),
		[
			['shared', 'ZCURR'],
			['stale', 'NEWER'],
			['tie', 'TIE-A']
		]
	);
});
