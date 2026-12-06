import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import {
	FixtureResearchStore,
	ResearchError,
	validateResearchOutput
} from '../../apps/web/src/lib/server/v03/research.ts';

const now = () => new Date('2026-10-10T12:00:00Z');
const evidence = [{ id: 'price:sma_200', value: 100 }];
const expiry = { eligible: true, synthetic: true, researchEnabled: true };

test('deduplicates concurrent requests and reserves at most five mock reviews across markets', async () => {
	const mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: ['DB'] });
	try {
		const db = await mf.getD1Database('DB');
		const migration = await readFile(
			new URL('../../migrations/003_analysis_research.sql', import.meta.url),
			'utf8'
		);
		for (const statement of migration
			.split(';')
			.map((item) => item.trim())
			.filter(Boolean)) {
			await db.prepare(statement).run();
		}
		const research = new FixtureResearchStore(db, { now });
		const request = (id: string, market: 'US' | 'JP') => ({
			runKey: 'run',
			instrumentId: id,
			strategyVersion: 'v03-v1',
			session: '2026-10-09',
			asOf: '2026-10-09T20:00:00Z',
			market,
			evidence,
			...expiry
		});
		const first = await Promise.all([
			research.review(request('one', 'JP')),
			research.review(request('one', 'JP'))
		]);
		assert.equal(first[0].reviewKey, first[1].reviewKey);
		const remaining = await Promise.allSettled(
			['two', 'three', 'four', 'five', 'six'].map((id, i) =>
				research.review(request(id, i % 2 ? 'US' : 'JP'))
			)
		);
		assert.equal(remaining.filter((entry) => entry.status === 'fulfilled').length, 4);
		assert.equal((await research.usage()).used, 5);
		await assert.rejects(research.review({ ...request('seven', 'JP'), researchEnabled: false }), {
			code: 'research_disabled'
		});
		await assert.rejects(research.review({ ...request('eight', 'JP'), synthetic: false }), {
			code: 'external_transfer_disabled'
		});
	} finally {
		await mf.dispose();
	}
});

test('rejects invented evidence and incompatible qualitative output', () => {
	const base = {
		assessment: 'mixed',
		summary: 'synthetic_review',
		claims: [{ kind: 'fact', textKey: 'observed_feature', evidenceIds: ['invented'] }]
	};
	assert.throws(() => validateResearchOutput(base, evidence), ResearchError);
	assert.throws(
		() => validateResearchOutput({ ...base, assessment: 'certain' }, evidence),
		ResearchError
	);
});
