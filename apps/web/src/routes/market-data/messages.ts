export const providerNames = { jquants: 'J-Quants', eodhd: 'EODHD' } as const;
export const providerSamples = { jquants: '7203', eodhd: 'AAPL.US' } as const;
export type MarketImportProvider = keyof typeof providerNames;

const errors = {
	en: {
		invalid_request: 'Enter one valid symbol and a date range of up to 31 calendar days.',
		invalid_session: 'Select a trading day in Japan as the start date.',
		provider_not_configured: 'Save an API key for this provider in Data connections.',
		vault_unavailable: 'API key storage is unavailable. Check Data connections.',
		authentication_required: 'Sign in with a passkey to import market data.',
		market_import_unavailable: 'Market data storage is unavailable. Try again later.',
		storage_unavailable: 'Market data storage is unavailable. Try again later.',
		provider_authentication: 'Check the API key and available data in your provider plan.',
		provider_invalid_request: 'The provider could not use this symbol or date range.',
		provider_invalid_response: 'The provider returned unusable data.',
		provider_http_error: 'The provider returned an error. Check your plan and the requested dates.',
		provider_transport_error: 'The provider could not be reached. Try again later.',
		provider_rate_limited: 'The provider rate limit was reached. Try again later.',
		provider_budget_exhausted: 'The request limit was reached. Try a shorter date range.',
		no_bars: 'The provider returned no daily prices for this symbol and date range.',
		import_failed: 'The import could not be completed. Try again.'
	},
	ja: {
		invalid_request: '有効な銘柄コードを1件入力し、31日以内の日付範囲を指定してください。',
		invalid_session: '開始日には日本市場の取引日を指定してください。',
		provider_not_configured: '「データ接続」でこのプロバイダーのAPIキーを保存してください。',
		vault_unavailable: 'APIキーの保存機能を利用できません。「データ接続」を確認してください。',
		authentication_required: '市場データを取り込むにはパスキーでサインインしてください。',
		market_import_unavailable:
			'市場データの保存機能を利用できません。時間をおいて再試行してください。',
		storage_unavailable: '市場データの保存機能を利用できません。時間をおいて再試行してください。',
		provider_authentication:
			'APIキーとプロバイダーの契約プランで取得できるデータを確認してください。',
		provider_invalid_request:
			'プロバイダーが指定の銘柄コードまたは日付範囲を受け付けませんでした。',
		provider_invalid_response: 'プロバイダーから有効なデータを取得できませんでした。',
		provider_http_error: 'プロバイダーがエラーを返しました。契約プランと指定日を確認してください。',
		provider_transport_error:
			'プロバイダーに接続できませんでした。時間をおいて再試行してください。',
		provider_rate_limited:
			'プロバイダーのリクエスト上限に達しました。時間をおいて再試行してください。',
		provider_budget_exhausted: 'リクエスト上限に達しました。日付範囲を短くして再試行してください。',
		no_bars: '指定した銘柄と期間の日足データを取得できませんでした。',
		import_failed: '取り込みを完了できませんでした。再試行してください。'
	}
};

export const marketDataMessages = {
	en: {
		title: 'Market data',
		description: 'Import daily prices using a saved provider connection.',
		import: 'Import daily prices',
		collection: 'Imported symbols',
		empty: 'Imported symbols will appear here.',
		credentials: 'Data connections',
		connect: 'Save an API key in Data connections to enable imports for this provider.',
		provider: 'Market and provider',
		symbol: 'Symbol',
		from: 'Start date',
		to: 'End date',
		range: 'Choose up to 31 calendar days within your provider plan’s coverage.',
		japanRange:
			'Start on a Japanese trading day. Choose up to 31 calendar days within your plan’s coverage.',
		pending: 'Importing prices…',
		imported: 'Import complete.',
		received: 'Received',
		stored: 'Stored',
		duplicates: 'Already stored',
		requests: 'Provider requests',
		viewChart: 'View chart',
		dataSource: 'Source',
		requestedDates: 'Requested dates',
		tradingDates: 'Imported trading dates',
		bars: 'Stored daily bars',
		lastObserved: 'Latest observation',
		limited: (count: string) => 'The chart shows the latest ' + count + ' trading sessions.',
		eodhdBasis: 'EODHD supplies unadjusted candle prices and split-adjusted volume.',
		detail: 'Real market data',
		errors: errors.en
	},
	ja: {
		title: '市場データ',
		description: '保存済みのデータ接続を使って日足を取り込みます。',
		import: '日足を取り込む',
		collection: '取り込んだ銘柄',
		empty: '取り込んだ銘柄がここに表示されます。',
		credentials: 'データ接続',
		connect: 'このプロバイダーのデータを取り込むには、「データ接続」でAPIキーを保存してください。',
		provider: '市場とプロバイダー',
		symbol: '銘柄コード',
		from: '開始日',
		to: '終了日',
		range: '契約プランで取得可能な期間内で、最長31日間を指定できます。',
		japanRange:
			'開始日には日本市場の取引日を選び、契約プランで取得可能な期間内で最長31日間を指定してください。',
		pending: '日足を取り込んでいます…',
		imported: '取り込み処理が完了しました。',
		received: '取得件数',
		stored: '保存件数',
		duplicates: '保存済み件数',
		requests: 'プロバイダーへのリクエスト数',
		viewChart: 'チャートを開く',
		dataSource: 'データ提供元',
		requestedDates: '指定期間',
		tradingDates: '取り込んだ取引日',
		bars: '保存済みの日足の件数',
		lastObserved: '最終観測日時',
		limited: (count: string) => 'チャートには直近' + count + '取引日を表示しています。',
		eodhdBasis: 'EODHD のローソク足は調整前の価格、出来高は株式分割調整済みの値です。',
		detail: '市場の実データ',
		errors: errors.ja
	}
};
