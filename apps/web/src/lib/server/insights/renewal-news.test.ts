import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	disabledNewsProvider,
	fixtureNewsProvider,
	previewNewsImport,
	selectRelatedNews
} from './renewal-news.ts';
const item = {
	id: '1',
	title: 'Example',
	url: 'https://example.com/story',
	source: 'Example',
	publishedAt: '2026-12-10T03:00:00Z',
	observedAt: '2026-12-10T03:05:00Z',
	importedAt: '2026-12-10T03:08:00Z',
	entities: [{ market: 'JP' as const, instrumentId: 'A' }],
	summary: null
};
test('disabled and fixture providers stay offline and exact-entity scoped', async () => {
	assert.deepEqual(
		await disabledNewsProvider.search({ market: 'JP', instrumentId: 'A', from: '', to: '' }),
		[]
	);
	assert.equal(
		(
			await fixtureNewsProvider([item]).search({
				market: 'JP',
				instrumentId: 'B',
				from: '',
				to: ''
			})
		).length,
		0
	);
});
test('JSON preview reports invalid rows and rejects unsafe URLs', () => {
	const preview = previewNewsImport(
		JSON.stringify([item, { ...item, id: '2', url: 'http://example.com' }]),
		new Date('2026-12-11')
	);
	assert.equal(preview.rows.length, 1);
	assert.equal(preview.errors[0].reason, 'invalid_url');
});
test('related selection keeps the earliest observed publication for duplicate URLs', () => {
	const later = {
		...item,
		id: '2',
		url: 'https://example.com/story/',
		publishedAt: '2026-12-10T04:00:00Z'
	};
	const result = selectRelatedNews([later, item], {
		market: 'JP',
		instrumentId: 'A',
		closeAt: '2026-12-10T03:30:00Z',
		now: new Date('2026-12-11')
	});
	assert.equal(result.length, 1);
	assert.equal(result[0].id, '1');
});
