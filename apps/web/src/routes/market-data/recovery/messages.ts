const en = {
	title: 'Daily collection recovery',
	back: 'Market data',
	description: 'Review recent daily market data collection failures and replay eligible jobs.',
	history: 'Recent failures',
	empty: 'No daily collection failures have been recorded.',
	emptyPage: 'No older failure records were found.',
	refresh: 'Refresh history',
	firstPage: 'Latest failures',
	nextPage: 'Older failures',
	pagination: 'Failure history pages',
	collectionMode: 'Collection mode',
	modes: { disabled: 'Disabled', fixture: 'Synthetic data', live: 'Live data' },
	modeDetails: {
		disabled: 'Daily collection is disabled. Failure history is still available.',
		fixture: 'Replay uses synthetic market data.',
		live: 'Replay uses the configured provider and its request budget.'
	},
	providers: { jquants: 'Japan · J-Quants', eodhd: 'United States · EODHD' },
	tradingDate: 'Trading date',
	market: 'Market and provider',
	failure: 'Failure',
	failedAt: 'Recorded (JST)',
	status: 'Status',
	failures: { delivery: 'Queue delivery retries exhausted', processing: 'Data collection failed' },
	states: {
		ready: 'Ready to replay',
		waiting: 'Waiting',
		replayed: 'Replay requested',
		complete: 'Complete'
	},
	outsideScope: 'Outside the current collection settings',
	replay: 'Replay',
	replayLabel: (date: string, market: string) => `Replay ${market} for ${date}`,
	submitting: 'Requesting replay…',
	results: {
		queued: 'The replay was queued.',
		scheduled: 'The replay was saved. The next scheduled run will submit it.'
	},
	errors: {
		disabled: 'Daily collection is disabled.',
		invalid_form: 'Refresh the history and try again.',
		not_ready: 'This failure can no longer be replayed. Review its current status.',
		unavailable: 'The replay request could not be completed. Try again.'
	}
};

const ja: typeof en = {
	title: '日次取得の復旧',
	back: '市場データ',
	description: '日次の市場データ取得で発生した最近の失敗を確認し、対象を再処理します。',
	history: '最近の失敗',
	empty: '日次取得の失敗は記録されていません。',
	emptyPage: 'これより前の失敗記録はありません。',
	refresh: '履歴を更新',
	firstPage: '最新の失敗',
	nextPage: '過去の失敗',
	pagination: '失敗履歴のページ',
	collectionMode: '取得モード',
	modes: { disabled: '無効', fixture: '架空データ', live: '本番データ' },
	modeDetails: {
		disabled: '日次取得は無効です。失敗履歴は引き続き確認できます。',
		fixture: '再処理には架空の市場データを使います。',
		live: '再処理には設定済みのデータ提供元とリクエスト予算を使います。'
	},
	providers: { jquants: '日本株 · J-Quants', eodhd: '米国株 · EODHD' },
	tradingDate: '取引日',
	market: '市場・データ提供元',
	failure: '失敗の理由',
	failedAt: '記録日時（日本時間）',
	status: '状態',
	failures: { delivery: 'キューの再配信上限に到達', processing: 'データ取得に失敗' },
	states: {
		ready: '再処理できます',
		waiting: '待機中',
		replayed: '再処理を受付済み',
		complete: '完了'
	},
	outsideScope: '現在の取得設定の対象外',
	replay: '再処理',
	replayLabel: (date, market) => `${date}の${market}を再処理`,
	submitting: '再処理をリクエスト中…',
	results: {
		queued: '再処理をキューに登録しました。',
		scheduled: '再処理を受け付けました。次回の定期実行でキューに登録します。'
	},
	errors: {
		disabled: '日次取得は無効です。',
		invalid_form: '履歴を更新して、もう一度操作してください。',
		not_ready: 'この記録は現在再処理できません。最新の状態を確認してください。',
		unavailable: '再処理を受け付けられませんでした。もう一度お試しください。'
	}
};

export const dailyRecoveryMessages = { en, ja };
