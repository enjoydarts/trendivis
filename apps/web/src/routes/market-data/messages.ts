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
		market_budget_exhausted: 'This import needs more requests than remain in the Trendivis budget.',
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
		market_budget_exhausted: '取り込みに必要なリクエスト数が、Trendivis の残り枠を超えています。',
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
		catalogDescription: 'Browse individual imports and symbols from the latest indexed Japan scan.',
		catalogSearchLabel: 'Symbol or name',
		catalogSearch: 'Search',
		catalogClearSearch: 'Clear search',
		catalogNoMatches: 'No symbols match your search.',
		catalogPagination: 'Symbol catalog pages',
		catalogPage: (page: string) => `Page ${page}`,
		catalogPreviousPage: 'Previous page',
		catalogNextPage: 'Next page',
		catalogFirstPage: 'Back to the first page',
		catalogRepairDescription:
			'Some saved Japan scan pages still need to be indexed. This uses data already in storage.',
		catalogRepair: 'Index saved pages',
		catalogRepairPending: 'Indexing saved pages…',
		catalogRepairUnavailable: 'Saved pages could not be indexed. Try again.',
		catalogRepairResult: (indexed: string, failed: string) =>
			`Pages indexed: ${indexed}. Pages that could not be indexed: ${failed}.`,
		credentials: 'Data connections',
		watchlist: 'Watchlist',
		budgetSettings: 'Request budgets',
		connect: 'Save an API key in Data connections to enable imports for this provider.',
		provider: 'Market and provider',
		importBudget: (day: string, month: string) =>
			`Trendivis import budget (UTC) · ${day} left today · ${month} left this month`,
		symbol: 'Symbol',
		jquantsExamples:
			'Enter 7203 for a stock or TOPIX for the index. TOPIX requires Light or higher.',
		eodhdExamples:
			'Enter AAPL.US for a stock or SOX.INDX for an index. Supported U.S. indices are shown in points.',
		indexLabel: 'Index',
		indexPoints: 'Index points',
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
		analysisInputs: 'Analysis inputs',
		compactionMonth: 'Month to consolidate',
		compactHistory: 'Consolidate stored bars',
		compactionStatuses: {
			compacted: 'History consolidated.',
			unchanged: 'This month already uses a single artifact.',
			limited: 'This month is too large to consolidate in one request.'
		},
		compactionErrors: {
			invalid: 'Choose a valid month.',
			unavailable: 'Stored history could not be consolidated.'
		},
		analysisSession: 'Trading date',
		confirmedProgress: (confirmed: string, required: string) =>
			`${confirmed} of ${required} required trading sessions have confirmed daily bars.`,
		downloadAnalysisInput: 'Download analysis input (JSON)',
		preparation: {
			calendar_unavailable: 'This date falls outside the available exchange calendar.',
			session_closed: 'The exchange was closed on this date.',
			waiting_for_close: 'The daily publication window is still open. Check again later.',
			calendar_history_short: 'The exchange calendar covers too few prior sessions for this date.',
			confirmed_history_short:
				'Import missing dates or reimport bars saved before the daily publication window ended.',
			history_read_limit: 'The stored history exceeds the limit for preparing an analysis input.',
			adjustment_unverified: 'Split adjustments need verification across the required sessions.',
			bars_ready: 'Confirmed daily bars are ready for the local analysis worker.',
			benchmark_ready:
				'Download this benchmark series to use alongside instrument data in the local analysis worker.'
		},
		errors: errors.en
	},
	ja: {
		title: '市場データ',
		description: '保存済みのデータ接続を使って日足を取り込みます。',
		import: '日足を取り込む',
		collection: '取り込んだ銘柄',
		empty: '取り込んだ銘柄がここに表示されます。',
		catalogDescription:
			'個別に取り込んだ銘柄と、索引を作成済みの最新の日本市場スキャンで取得した銘柄を表示します。',
		catalogSearchLabel: '銘柄コードまたは銘柄名',
		catalogSearch: '検索',
		catalogClearSearch: '検索をクリア',
		catalogNoMatches: '検索条件に一致する銘柄がありません。',
		catalogPagination: '銘柄一覧のページ',
		catalogPage: (page: string) => `${page}ページ目`,
		catalogPreviousPage: '前のページ',
		catalogNextPage: '次のページ',
		catalogFirstPage: '最初のページに戻る',
		catalogRepairDescription:
			'日本市場スキャンの保存済みデータの一部は、銘柄一覧から参照できません。保存済みデータから索引を作成できます。',
		catalogRepair: '保存済みデータから索引を作成',
		catalogRepairPending: '索引を作成しています…',
		catalogRepairUnavailable: '保存済みデータの索引を作成できませんでした。再試行してください。',
		catalogRepairResult: (indexed: string, failed: string) =>
			`索引を作成したページは${indexed}件、作成できなかったページは${failed}件です。`,
		credentials: 'データ接続',
		watchlist: 'ウォッチリスト',
		budgetSettings: 'API 呼び出し上限',
		connect: 'このプロバイダーのデータを取り込むには、「データ接続」でAPIキーを保存してください。',
		provider: '市場とプロバイダー',
		importBudget: (day: string, month: string) =>
			`Trendivis の取り込みリクエスト残数（UTC） · 本日${day}件 · 今月${month}件`,
		symbol: '銘柄コード',
		jquantsExamples:
			'株式は7203などのコード、指数はTOPIXを入力します。TOPIXはLight以上で取得できます。',
		eodhdExamples:
			'入力例は株式なら AAPL.US、指数なら SOX.INDX です。対応する米国の指数はポイントで表示します。',
		indexLabel: '指数',
		indexPoints: '指数ポイント',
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
		analysisInputs: '分析用の日足',
		compactionMonth: 'まとめる月',
		compactHistory: '保存済みの日足をまとめる',
		compactionStatuses: {
			compacted: '日足をまとめました。',
			unchanged: 'この月の日足はまとめ済みです。',
			limited: 'この月のデータ量が1回の処理上限を超えています。'
		},
		compactionErrors: {
			invalid: '有効な月を選んでください。',
			unavailable: '日足をまとめられませんでした。'
		},
		analysisSession: '対象取引日',
		confirmedProgress: (confirmed: string, required: string) =>
			`必要な${required}取引日のうち、${confirmed}取引日分の日足が確認済みです。`,
		downloadAnalysisInput: '分析用データをダウンロード（JSON）',
		preparation: {
			calendar_unavailable: 'この日付は取引カレンダーの対象期間外です。',
			session_closed: 'この日は取引所の休場日です。',
			waiting_for_close: '日足データの公表待ちです。時間をおいて再度確認してください。',
			calendar_history_short: '取引カレンダーに、分析に必要な過去の取引日が足りません。',
			confirmed_history_short:
				'不足している日足や、データの公表が完了する前に保存した日足を取り込んでください。',
			history_read_limit: '保存済みデータが分析用の日足を準備する際の読み込み上限を超えています。',
			adjustment_unverified: '必要な取引日について、株式分割の調整内容を確認する必要があります。',
			bars_ready: 'ローカルの分析ワーカーで使用できる日足がそろっています。',
			benchmark_ready:
				'この指数データをダウンロードすると、ローカルの分析ワーカーで銘柄データの比較に使えます。'
		},
		errors: errors.ja
	}
};
