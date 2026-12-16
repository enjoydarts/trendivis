import { buildUsageSql, summarize } from './d1-report.ts';

export type D1EmailBindings = {
	RESEND_API_KEY?: string;
	D1_ALERT_FROM?: string;
	D1_ALERT_TO?: string;
	D1_ANALYTICS_TOKEN?: string;
	D1_ACCOUNT_ID?: string;
};

type Alert = { workload: string; operation: string; rowsRead: number; rowsWritten: number };
type Mail = { key: string; subject: string; text: string };
const hour = 3_600_000;
const day = hour * 24;
const number = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 0 });
const dateOf = (time: number) => new Date(time).toISOString().slice(0, 10);
const mailbox = /^[^\s<>,;@]+@[^\s<>,;@]+\.[^\s<>,;@]+$/;

// Best-effort suppression within one isolate. Resend handles concurrent isolates.
// Only keep fixed operation/time keys here, never promises or request data.
const accepted = new Map<string, number>();

function configured(env: D1EmailBindings) {
	if (!env.RESEND_API_KEY && !env.D1_ALERT_FROM && !env.D1_ALERT_TO) return false;
	if (
		env.RESEND_API_KEY &&
		mailbox.test(env.D1_ALERT_FROM ?? '') &&
		mailbox.test(env.D1_ALERT_TO ?? '')
	)
		return true;
	console.warn({ event: 'd1_email_configuration_incomplete' });
	return false;
}

async function send(env: D1EmailBindings, mail: Mail, requestFetch: typeof fetch) {
	if ((accepted.get(mail.key) ?? 0) > Date.now()) return;
	try {
		const response = await requestFetch('https://api.resend.com/emails', {
			method: 'POST',
			redirect: 'error',
			signal: AbortSignal.timeout(5000),
			headers: {
				Authorization: 'Bearer ' + env.RESEND_API_KEY,
				'Content-Type': 'application/json',
				'Idempotency-Key': mail.key
			},
			body: JSON.stringify({
				from: env.D1_ALERT_FROM,
				to: [env.D1_ALERT_TO],
				subject: mail.subject,
				text: mail.text
			})
		});
		if (!response.ok) {
			console.warn({ event: 'd1_email_failed', status: response.status });
			return;
		}
		if (accepted.size >= 256) accepted.delete(accepted.keys().next().value!);
		accepted.set(mail.key, Date.now() + day);
	} catch {
		console.warn({ event: 'd1_email_failed' });
	}
}

export const immediateReads = 1_000_000;
export const immediateWrites = 100_000;

export async function notifyD1Alert(
	env: D1EmailBindings,
	alert: Alert,
	now = Date.now(),
	requestFetch = globalThis.fetch
) {
	const reads = alert.rowsRead >= immediateReads;
	const writes = alert.rowsWritten >= immediateWrites;
	if ((!reads && !writes) || !configured(env)) return;
	// Keep the payload stable for each key. The exact measurements are in the Worker log.
	const category = reads && writes ? 'both' : reads ? 'read' : 'write';
	const period = Math.floor(now / hour);
	const start = new Date(period * hour + 9 * hour).toISOString().slice(0, 13).replace('T', ' ');
	const limit =
		reads && writes
			? '読み取り100万行以上・書き込み10万行'
			: reads
				? '読み取り100万行'
				: '書き込み10万行';
	await send(
		env,
		{
			key: ['trendivis-d1', category, period, alert.workload, alert.operation].join('/'),
			subject: '[Trendivis] D1 ' + limit + '以上を検知 — ' + alert.operation,
			text: [
				start + '時台（日本時間）に、1回の呼び出しで' + limit + '以上を記録しました。',
				'実行区分　' + alert.workload,
				'処理　' + alert.operation,
				'実測値は Workers のログで d1_usage_alert を検索してください。',
				'同じ処理の同種の通知はこの時間帯に1回です。'
			].join('\n')
		},
		requestFetch
	);
}

type Daily = ReturnType<typeof summarize>['daily'][number];

function reportMail(date: string, report: Daily | undefined): Mail {
	const key = 'trendivis-d1/daily/' + date;
	if (!report)
		return {
			key,
			subject: '[Trendivis] D1 日次データなし ' + date,
			text:
				'対象日 ' +
				date +
				' UTC の計測データがありません。Analytics Engine の受信状況を確認してください。'
		};
	const top = [...report.operations].sort((a, b) => b.grossCostUsd - a.grossCostUsd).slice(0, 5);
	return {
		key,
		subject: '[Trendivis] D1 日次レポート ' + date + (report.alert ? '（警告）' : ''),
		text: [
			'集計日　' + date + ' UTC（日本時間 9時から翌朝9時まで）',
			'読み取り　' + number.format(report.rowsRead) + ' 行',
			'書き込み　' + number.format(report.rowsWritten) + ' 行',
			'SQL 実行　' + number.format(report.executions) + ' 回',
			'SQL 累計時間　' + number.format(report.durationMs) + ' ms',
			'推定従量料金　US$' + report.grossCostUsd.toFixed(4) + '（含有枠控除前）',
			...(report.readGrowth === null
				? []
				: ['読み取り前日比　' + report.readGrowth.toFixed(2) + ' 倍']),
			'',
			'推定料金の高い処理',
			...top.map(
				(op) =>
					op.workload +
					' / ' +
					op.operation +
					'　読取 ' +
					number.format(op.rowsRead) +
					' 行、書込 ' +
					number.format(op.rowsWritten) +
					' 行'
			),
			'',
			'Analytics Engine の標本に基づく推定値です。対象は計測を有効にした Worker です。'
		].join('\n')
	};
}

export async function checkD1Usage(
	env: D1EmailBindings,
	now: number,
	requestFetch = globalThis.fetch
) {
	if (!configured(env)) return;
	if (!env.D1_ANALYTICS_TOKEN || !/^[a-f0-9]{32}$/i.test(env.D1_ACCOUNT_ID ?? '')) {
		console.warn({ event: 'd1_email_analytics_configuration_incomplete' });
		return;
	}
	const daily = now % day < 15 * 60_000;
	const target = daily ? now - day : now;
	let report: Daily | undefined;
	try {
		const response = await requestFetch(
			'https://api.cloudflare.com/client/v4/accounts/' +
				env.D1_ACCOUNT_ID +
				'/analytics_engine/sql',
			{
				method: 'POST',
				redirect: 'error',
				signal: AbortSignal.timeout(10000),
				headers: {
					Authorization: 'Bearer ' + env.D1_ANALYTICS_TOKEN,
					'Content-Type': 'text/plain'
				},
				body: buildUsageSql({ from: dateOf(target - day), until: dateOf(target + day) })
			}
		);
		if (!response.ok) throw new Error('Analytics unavailable');
		const { data } = (await response.json()) as { data: unknown };
		if (!Array.isArray(data)) throw new Error('Missing data');
		const result = summarize(data);
		report = result.daily.find((row) => row.day === dateOf(target));
		if (result.unknownCoverage.metadata || result.unknownCoverage.sampleWeightMissing)
			console.warn({ event: 'd1_email_incomplete_coverage' });
	} catch {
		console.warn({ event: 'd1_email_analytics_failed' });
		await send(
			env,
			{
				key: 'trendivis-d1/monitor/' + dateOf(now),
				subject: '[Trendivis] D1 使用量の集計に失敗しました',
				text:
					dateOf(now) +
					' UTC の定期確認で集計できませんでした。Analytics Engine の設定と読み取り権限を確認してください。'
			},
			requestFetch
		);
		return;
	}
	if (daily) return send(env, reportMail(dateOf(target), report), requestFetch);
	if (!report?.alert) return;
	const categories = [];
	if (report.rowsRead >= 1_000_000_000) categories.push(['read', '読み取りが10億行以上']);
	if (report.rowsWritten >= 5_000_000) categories.push(['write', '書き込みが500万行以上']);
	if (report.readGrowth !== null && report.readGrowth >= 2)
		categories.push(['growth', '読み取りが前日全体の2倍以上']);
	for (const [category, reason] of categories)
		await send(
			env,
			{
				key: 'trendivis-d1/limit/' + dateOf(target) + '/' + category,
				subject: '[Trendivis] D1 ' + reason,
				text:
					dateOf(target) +
					' UTC の累計で' +
					reason +
					'になりました。D1 Insights で上位クエリとバックフィルの状況を確認してください。'
			},
			requestFetch
		);
}
