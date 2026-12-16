import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkD1Usage, notifyD1Alert } from '../../apps/web/src/lib/server/d1-email.ts';

const configured = {
	RESEND_API_KEY: 're_test',
	D1_ALERT_FROM: 'alerts@example.com',
	D1_ALERT_TO: 'owner@example.com',
	D1_ANALYTICS_TOKEN: 'ae_test',
	D1_ACCOUNT_ID: 'a'.repeat(32)
};

function emailFetch(calls: Array<{ url: string; init?: RequestInit }>) {
	return async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({ url: String(input), init });
		return Response.json({ id: 'email-1' });
	};
}

test('sends one threshold alert with Japanese details and an idempotency key', async () => {
	const calls: Array<{ url: string; init?: RequestInit }> = [];
	const alert = {
		workload: 'backfill.us',
		operation: 'us.pendingDate',
		rowsRead: 1_000_000,
		rowsWritten: 0
	};
	await notifyD1Alert(configured, alert, Date.UTC(2026, 11, 15, 12), emailFetch(calls));
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.url, 'https://api.resend.com/emails');
	assert.equal(calls[0]?.init?.method, 'POST');
	const headers = new Headers(calls[0]?.init?.headers);
	assert.ok(headers.get('Idempotency-Key'));
	assert.equal(headers.get('authorization'), 'Bearer re_test');
	const body = JSON.parse(String(calls[0]?.init?.body));
	assert.equal(body.from, configured.D1_ALERT_FROM);
	assert.deepEqual(body.to, [configured.D1_ALERT_TO]);
	assert.match(body.text, /backfill\.us/);
	assert.match(body.text, /100万行/);
	await notifyD1Alert(configured, alert, Date.UTC(2026, 11, 15, 12, 1), emailFetch(calls));
	assert.equal(calls.length, 1, 'repeated alerts in the same time window are suppressed');
});

test('does not send when email configuration is incomplete', async () => {
	let calls = 0;
	const request = async () => {
		calls++;
		return Response.json({});
	};
	await notifyD1Alert(
		{ ...configured, RESEND_API_KEY: '' },
		{
			workload: 'normal',
			operation: 'select.foo',
			rowsRead: 1_000_000,
			rowsWritten: 0
		},
		Date.UTC(2026, 11, 15),
		request
	);
	assert.equal(calls, 0);
});

test('does not propagate Resend errors to the caller', async () => {
	const failing = async () => new Response('unavailable', { status: 503 });
	await assert.doesNotReject(() =>
		notifyD1Alert(
			configured,
			{
				workload: 'normal',
				operation: 'select.foo',
				rowsRead: 1_000_000,
				rowsWritten: 0
			},
			Date.UTC(2026, 11, 15),
			failing
		)
	);
});

function analyticsFetch(rows: object[], calls: string[]) {
	return async (input: RequestInfo | URL, init?: RequestInit) => {
		assert.equal(
			String(input),
			'https://api.cloudflare.com/client/v4/accounts/' +
				configured.D1_ACCOUNT_ID +
				'/analytics_engine/sql'
		);
		assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ae_test');
		calls.push(String(init?.body));
		return Response.json({ data: rows });
	};
}

test('daily usage query emails previous-day totals at UTC midnight', async () => {
	const urls: string[] = [];
	const emails: Array<{ url: string; init?: RequestInit }> = [];
	const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).includes('api.resend.com')) return emailFetch(emails)(input, init);
		return analyticsFetch(
			[
				{
					day: '2026-12-14',
					workload: 'backfill.us',
					operation: 'us.pendingDate',
					rows_read: 2_000_000,
					rows_written: 0,
					duration_ms: 40_000,
					executions: 50,
					unknown_metadata: 0,
					missing_sample_weight: 0
				}
			],
			urls
		)(input, init);
	};
	await checkD1Usage(configured, Date.UTC(2026, 11, 15, 0), fetch);
	assert.equal(urls.length, 1);
	assert.match(urls[0]!, /2026-12-13/);
	assert.match(urls[0]!, /2026-12-15/);
	assert.equal(emails.length, 1);
	assert.match(JSON.parse(String(emails[0]?.init?.body)).text, /2026-12-14/);
});

test('daily usage query emails current-day threshold at 00:15 UTC', async () => {
	const urls: string[] = [];
	const emails: Array<{ url: string; init?: RequestInit }> = [];
	const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).includes('api.resend.com')) return emailFetch(emails)(input, init);
		return analyticsFetch(
			[
				{
					day: '2026-12-15',
					workload: 'normal',
					operation: 'select.foo',
					rows_read: 1_000_000_000,
					rows_written: 0,
					duration_ms: 1_000,
					executions: 10,
					unknown_metadata: 0,
					missing_sample_weight: 0
				}
			],
			urls
		)(input, init);
	};
	await checkD1Usage(configured, Date.UTC(2026, 11, 15, 0, 15), fetch);
	assert.equal(urls.length, 1);
	assert.match(urls[0]!, /2026-12-14/);
	assert.match(urls[0]!, /2026-12-16/);
	assert.equal(emails.length, 1);
	assert.match(JSON.parse(String(emails[0]?.init?.body)).text, /2026-12-15/);
});

test('a transient failure leaves the same write alert eligible for retry', async () => {
	const calls: Array<{ url: string; init?: RequestInit }> = [];
	const now = Date.UTC(2026, 11, 16, 12);
	const alert = {
		workload: 'daily.scan',
		operation: 'insert.prices',
		rowsRead: 0,
		rowsWritten: 100_000
	};
	await notifyD1Alert(configured, alert, now, async (input, init) => {
		calls.push({ url: String(input), init });
		throw new Error('offline');
	});
	await notifyD1Alert(configured, alert, now + 60_000, emailFetch(calls));
	await notifyD1Alert(configured, alert, now + 3_600_000, emailFetch(calls));
	assert.equal(calls.length, 3);
	const keys = calls.map((c) => new Headers(c.init?.headers).get('Idempotency-Key'));
	assert.equal(keys[0], keys[1]);
	assert.notEqual(keys[1], keys[2]);
	assert.match(String(calls[1]?.init?.body), /書き込み10万行/);
});

test('analytics errors are reported once without forwarding credentials or the response', async () => {
	const calls: Array<{ url: string; init?: RequestInit }> = [];
	const request = async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).includes('api.resend.com')) return emailFetch(calls)(input, init);
		return new Response('private-error-detail', { status: 403 });
	};
	await checkD1Usage(configured, Date.UTC(2026, 11, 17, 12), request);
	await checkD1Usage(configured, Date.UTC(2026, 11, 17, 12, 15), request);
	assert.equal(calls.length, 1);
	assert.doesNotMatch(String(calls[0]?.init?.body), /ae_test|private-error-detail|re_test/);
	assert.match(String(calls[0]?.init?.body), /集計に失敗/);
});
