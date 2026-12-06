export type Locale = 'en' | 'ja';

const en = {
	skip: 'Skip to content',
	overview: 'Overview',
	signals: 'Signals',
	analysis: 'Analysis',
	marketData: 'Market data',
	connections: 'Data connections',
	passkeys: 'Passkeys',
	navigation: 'Main navigation',
	openMenu: 'Open menu',
	closeMenu: 'Close menu',
	theme: 'Theme',
	light: 'Light theme',
	dark: 'Dark theme',
	language: 'Language',
	workspace: 'Research workspace',
	synthetic: 'Synthetic data',
	mode: 'Offline fixture mode',
	marketOverview: 'Market overview',
	overviewHint: 'Daily market scans and technical signals across the US and Japan.',
	all: 'All markets',
	US: 'United States',
	JP: 'Japan',
	market: 'Market',
	runScan: 'Run scan',
	scanning: 'Running scan…',
	scanDone: 'Scan completed.',
	scanError: 'The scan could not be completed. Run the scan again.',
	monitored: 'Monitored',
	succeeded: 'Scan coverage',
	strong: 'Strong signals',
	aiQueue: 'AI queue',
	instruments: 'Instruments in scope',
	scansCompleted: 'Instruments scanned',
	score80: 'Score ≥ 80 and new trigger',
	disabled: 'AI disabled',
	latest: 'Latest signals',
	viewAll: 'View all signals',
	closeData: 'Confirmed daily bars',
	instrument: 'Instrument',
	trigger: 'Evidence',
	direction: 'Direction',
	score: 'Score',
	session: 'Session',
	bullish: 'Bullish',
	bearish: 'Bearish',
	unchanged: 'Unchanged',
	breadth: 'Market breadth',
	breadthHint: 'Price changes across the selected fixture universe.',
	runStatus: 'Scan status',
	noRun: 'No scan has been recorded. Run a scan to populate the workspace.',
	runRecorded: 'Run recorded',
	confirmed: 'Confirmed',
	stale: 'Stale',
	pages: 'Mock pages',
	budget: 'External usage',
	calls: 'External calls',
	noSignals: 'No signals match these criteria.',
	listHint: 'Filter technical signals and inspect the evidence behind each score.',
	allDirections: 'All directions',
	minScore: 'Minimum score',
	sort: 'Sort',
	byScore: 'Highest score',
	latestFirst: 'Most recent',
	from: 'From',
	to: 'To',
	rule: 'Rule version',
	allRules: 'All rules',
	strongOnly: 'Strong only',
	apply: 'Apply filters',
	reset: 'Reset filters',
	next: 'Next page',
	first: 'First page',
	filters: 'Signal filters',
	signalDetail: 'Signal detail',
	backToSignals: 'All signals',
	priceHistory: 'Price history',
	daily: 'Daily',
	weekly: 'Weekly',
	monthly: 'Monthly',
	dailyChart: 'Daily price chart',
	weeklyChart: 'Weekly price chart',
	monthlyChart: 'Monthly price chart',
	chartEmpty: 'There are not enough confirmed bars for this timeframe.',
	price: 'Close',
	volume: 'Volume',
	rsi: 'RSI (14)',
	macd: 'MACD',
	chartSession: 'Inspect a chart session',
	signalMarker: 'Signal session',
	insufficient: 'Insufficient data',
	scoreBreakdown: 'Score breakdown',
	scoreHint:
		'Points measure alignment with the rule. The score is separate from outcome probability.',
	coverage: 'Coverage',
	evidenceDetails: 'Evidence details',
	outcome: 'Outcome evaluation',
	outcomeHint: 'Measured from the next session’s open to the target session’s close.',
	horizon: 'Horizon',
	result: 'Status',
	entry: 'Entry',
	exit: 'Exit',
	priceChange: 'Price change',
	directionChange: 'Directional return',
	pending: 'Pending',
	complete: 'Complete',
	missing: 'Missing',
	censored: 'Censored',
	sessions: 'sessions',
	notification: 'Notification preview',
	previewHint: 'Local preview for research use.',
	notifyEligible: 'Eligible for notification',
	notifySuppressed: 'Notification suppressed',
	noEvidence: 'No scored evidence is available.',
	asOf: 'As of',
	currency: 'Currency',
	dataQuality: 'Data quality',
	ready: 'Confirmed fixture bars',
	research: 'AI research',
	researchHint: 'AI research is disabled in offline fixture mode.',
	backtest: 'Fixture backtest',
	samples: 'Completed samples',
	excluded: 'Excluded',
	mean: 'Mean price change',
	accuracy: 'Direction match',
	benchmark: 'Benchmark excess',
	outcomesPending: 'Pending samples',
	median: 'Median price change',
	moreMetrics: 'Distribution and excursions',
	averageAdverse: 'Mean adverse excursion',
	averageFavorable: 'Mean favorable excursion',
	quartileRange: '25th–75th percentile',
	errorTitle: 'Unable to load this page',
	errorBody: 'Try reloading the page or return to the workspace.',
	missingTitle: 'Signal not found',
	reload: 'Reload page'
} as const;

const ja = {
	skip: 'メインコンテンツへ移動',
	overview: '概要',
	signals: 'シグナル',
	analysis: '分析',
	marketData: '市場データ',
	connections: 'データ接続',
	passkeys: 'パスキー',
	navigation: 'メインナビゲーション',
	openMenu: 'メニューを開く',
	closeMenu: 'メニューを閉じる',
	theme: 'テーマ',
	light: 'ライトテーマ',
	dark: 'ダークテーマ',
	language: '言語',
	workspace: 'リサーチワークスペース',
	synthetic: '架空データ',
	mode: 'オフラインモード',
	marketOverview: '市場概要',
	overviewHint: '米国と日本の日次スキャンおよびテクニカルシグナルを確認します。',
	all: '全市場',
	US: '米国',
	JP: '日本',
	market: '市場',
	runScan: 'スキャン実行',
	scanning: 'スキャン中…',
	scanDone: 'スキャンが完了しました。',
	scanError: 'スキャンに失敗しました。もう一度お試しください。',
	monitored: '監視銘柄',
	succeeded: 'スキャン進捗',
	strong: '強いシグナル',
	aiQueue: 'AI キュー',
	instruments: '対象銘柄数',
	scansCompleted: 'スキャン済みの銘柄',
	score80: 'スコア80以上かつ新規トリガー',
	disabled: 'AI 無効',
	latest: '最新シグナル',
	viewAll: 'すべてのシグナル',
	closeData: '確定日足',
	instrument: '銘柄',
	trigger: '根拠',
	direction: '方向',
	score: 'スコア',
	session: '取引日',
	bullish: '強気',
	bearish: '弱気',
	unchanged: '変動なし',
	breadth: '騰落状況',
	breadthHint: '選択した架空のユニバースにおける価格変動。',
	runStatus: 'スキャン状況',
	noRun: '実行記録がありません。スキャンを実行してください。',
	runRecorded: '実行済み',
	confirmed: '確定',
	stale: '遅延',
	pages: '模擬ページ数',
	budget: '外部サービス使用量',
	calls: '外部リクエスト',
	noSignals: '条件に一致するシグナルがありません。',
	listHint: '条件で絞り込み、各スコアの根拠を確認します。',
	allDirections: 'すべての方向',
	minScore: '最低スコア',
	sort: '並び順',
	byScore: 'スコアの高い順',
	latestFirst: '新しい順',
	from: '開始日',
	to: '終了日',
	rule: 'ルール版',
	allRules: 'すべてのルール',
	strongOnly: '強いシグナルのみ',
	apply: '絞り込む',
	reset: '条件を解除',
	next: '次のページ',
	first: '最初のページ',
	filters: '絞り込み条件',
	signalDetail: 'シグナル詳細',
	backToSignals: 'シグナル一覧',
	priceHistory: '価格履歴',
	daily: '日足',
	weekly: '週足',
	monthly: '月足',
	dailyChart: '日足価格チャート',
	weeklyChart: '週足価格チャート',
	monthlyChart: '月足価格チャート',
	chartEmpty: 'この時間足を表示するための確定バーが不足しています。',
	price: '終値',
	volume: '出来高',
	rsi: 'RSI（14）',
	macd: 'MACD',
	chartSession: 'チャート上の取引日を選択',
	signalMarker: 'シグナル発生日',
	insufficient: 'データ不足',
	scoreBreakdown: 'スコア内訳',
	scoreHint: '得点はルールとの一致を示します。事後成績の確率とは別の指標です。',
	coverage: '評価カバレッジ',
	evidenceDetails: '根拠の詳細',
	outcome: '事後評価',
	outcomeHint: '翌取引日の始値から、評価対象日の終値までを計測します。',
	horizon: '期間',
	result: '状態',
	entry: '開始日',
	exit: '終了日',
	priceChange: '価格変化率',
	directionChange: '方向調整後の変化率',
	pending: '未確定',
	complete: '確定',
	missing: 'データ欠損',
	censored: '打ち切り',
	sessions: '取引日',
	notification: '通知プレビュー',
	previewHint: 'リサーチ情報のローカルプレビュー。',
	notifyEligible: '通知条件を満たしています',
	notifySuppressed: '通知対象外',
	noEvidence: '加点された根拠がありません。',
	asOf: '確定時刻',
	currency: '通貨',
	dataQuality: 'データ品質',
	ready: '確定した架空バー',
	research: 'AI リサーチ',
	researchHint: 'オフラインモードでは AI リサーチが無効です。',
	backtest: '架空データのバックテスト',
	samples: '確定標本数',
	excluded: '除外数',
	mean: '平均価格変化率',
	accuracy: '方向一致率',
	benchmark: 'ベンチマーク超過',
	outcomesPending: '未確定標本数',
	median: '価格変化率の中央値',
	moreMetrics: '分布と最大変動',
	averageAdverse: '最大逆行幅の平均',
	averageFavorable: '最大順行幅の平均',
	quartileRange: '第25〜75パーセンタイル',
	errorTitle: 'ページを表示できません',
	errorBody: 'ページを再読み込みするか、ワークスペースに戻ってください。',
	missingTitle: 'シグナルが見つかりません',
	reload: '再読み込み'
} satisfies Record<keyof typeof en, string>;

export const messages = { en, ja };
export type Messages = (typeof messages)[Locale];

export const families = {
	en: {
		trend: 'Trend',
		momentum: 'Momentum',
		breakout: 'Breakout',
		confirmation: 'Volume confirmation',
		weekly: 'Weekly trend'
	},
	ja: {
		trend: 'トレンド',
		momentum: 'モメンタム',
		breakout: 'ブレイクアウト',
		confirmation: '出来高の裏付け',
		weekly: '週足トレンド'
	}
};

const evidenceText = {
	en: {
		trend: [
			'Close and moving averages align in this direction.',
			'Close and moving averages do not align in this direction.'
		],
		momentum: ['MACD crossed in this direction.', 'No MACD crossing in this direction.'],
		breakout: [
			'Close broke out of the prior 20-session range in this direction.',
			'No break of the prior 20-session range in this direction.'
		],
		confirmation: [
			'Relative volume met the rule threshold.',
			'Relative volume remained below the rule threshold.'
		],
		weekly: [
			'The last confirmed weekly close and its moving average align in this direction.',
			'Confirmed weekly bars did not satisfy this direction.'
		]
	},
	ja: {
		trend: [
			'終値と移動平均線の並びがこの方向と一致しています。',
			'終値と移動平均線の並びがこの方向と一致しません。'
		],
		momentum: [
			'MACD がこの方向にシグナル線を抜けました。',
			'MACD はこの方向にシグナル線を抜けていません。'
		],
		breakout: [
			'終値が直前20取引日のレンジをこの方向に抜けました。',
			'終値は直前20取引日のレンジをこの方向に抜けていません。'
		],
		confirmation: [
			'相対出来高がルールの基準値に達しました。',
			'相対出来高はルールの基準値を下回りました。'
		],
		weekly: [
			'直近の確定週足の終値と移動平均線がこの方向と一致しています。',
			'確定週足はこの方向の条件を満たしませんでした。'
		]
	}
};

export function evidenceDescription(
	locale: Locale,
	evidence: { family: keyof (typeof families)['en']; evaluable: boolean; points: number }
): string {
	if (!evidence.evaluable) return messages[locale].insufficient;
	return (
		evidenceText[locale][evidence.family][evidence.points > 0 ? 0 : 1] ??
		messages[locale].insufficient
	);
}

export function number(value: number | null, locale: Locale, maximumFractionDigits = 0): string {
	return value === null
		? '—'
		: new Intl.NumberFormat(locale, { maximumFractionDigits }).format(value);
}

export function percent(value: number | null, locale: Locale, signed = false): string {
	return value === null
		? '—'
		: new Intl.NumberFormat(locale, {
				style: 'percent',
				maximumFractionDigits: 1,
				signDisplay: signed ? 'exceptZero' : 'auto'
			}).format(value);
}

export function localDateTime(value: string, timeZone: string, locale: Locale): string {
	return new Intl.DateTimeFormat(locale, {
		timeZone,
		month: 'short',
		day: 'numeric',
		year: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23'
	}).format(new Date(value));
}

export function pricePercent(value: number | null, locale: Locale, signed = false): string {
	return percent(value === null ? null : value / 100, locale, signed);
}

const valueLabels: Record<string, Record<Locale, string>> = {
	close: { en: 'Close', ja: '終値' },
	sma20: { en: 'SMA 20', ja: 'SMA 20' },
	sma50: { en: 'SMA 50', ja: 'SMA 50' },
	sma200: { en: 'SMA 200', ja: 'SMA 200' },
	macd: { en: 'MACD', ja: 'MACD' },
	macdSignal: { en: 'MACD signal', ja: 'MACD シグナル' },
	previousMacd: { en: 'Prior MACD', ja: '前回 MACD' },
	previousMacdSignal: { en: 'Prior MACD signal', ja: '前回 MACD シグナル' },
	breakoutLevel: { en: 'Breakout level', ja: 'ブレイクアウト水準' },
	rvol20: { en: 'Relative volume (20)', ja: '相対出来高（20）' }
};

export function valueLabel(key: string, locale: Locale): string {
	return valueLabels[key]?.[locale] ?? key;
}
