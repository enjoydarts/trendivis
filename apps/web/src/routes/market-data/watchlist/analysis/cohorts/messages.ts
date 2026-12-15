const en = {
	title: 'Signal comparison',
	back: 'Watchlist analysis',
	privateDescription:
		'Compare published watchlist triggers with those meeting the saved score threshold.',
	description:
		'Compare published watchlist signals, signals meeting a score threshold, and signals supported by the offline mock review.',
	settings: 'Comparison settings',
	from: 'First publication from',
	to: 'First publication to',
	asOf: 'Results as of (JST)',
	direction: 'Direction',
	directions: { all: 'All directions', bull: 'Bullish', bear: 'Bearish' },
	scoreThreshold: 'Score threshold',
	cost: 'Round-trip cost (bps)',
	slippage: 'Round-trip slippage (bps)',
	run: 'Run comparison',
	results: 'Comparison results',
	emptyResults: 'Run a comparison or open a saved report.',
	noEvents: 'No published events match these settings.',
	horizon: 'Holding period',
	cohorts: {
		trigger: 'All triggers',
		trigger_score: 'Trigger + score',
		trigger_score_ai: 'Trigger + score + AI (offline mock)'
	},
	offlineMockCoverage: 'Offline mock review coverage',
	offlineMockCoverageBasis: 'Breakdown of events that meet the score threshold.',
	offlineMockUnavailable: 'AI comparison is unavailable in this saved report.',
	offlineMockCounts: {
		timelySupportive: 'Timely supportive',
		timelyOther: 'Timely non-supportive',
		late: 'Late',
		unverifiedEntry: 'Unverified entry time',
		noVerifiedReview: 'No verified review'
	},
	offlineMockTiming:
		'The AI cohort uses only supportive reviews that cite the exact original signal from its first publication and were available strictly before the intended opening of the Japanese market. Reviews available at that instant count as late.',
	offlineMockUnverified:
		'The review coverage breakdown counts unverified opening times separately. Legacy reviews and re-reviews without verified original-signal provenance count as no verified review.',
	offlineMockScope:
		'The deterministic offline mock tests how the comparison workflow handles review evidence. Live model efficacy is outside this report’s scope.',
	coverage: 'Coverage',
	netMean: 'Mean modeled net directional return',
	netMedian: 'Median modeled net return',
	netQuartiles: '25th–75th percentile',
	benchmark: 'Mean modeled net benchmark excess',
	benchmarkSamples: 'Benchmark samples',
	positive: 'Gross positive rate',
	grossMfe: 'Mean gross favorable excursion',
	grossMae: 'Mean gross adverse excursion',
	closeToClose: 'Mean descriptive close-to-close return',
	closeToCloseSamples: 'Close-to-close samples',
	detailed: 'Detailed statistics',
	pending: 'Pending',
	unfilled: 'Unfilled',
	missing: 'Missing',
	censored: 'Censored',
	asOfCaption: 'Report cutoff (JST)',
	method: 'Method and provenance',
	firstPublication:
		'The date range includes each event’s first publication in Japan Standard Time. The cutoff limits which published events and evaluated results the report can use.',
	subset:
		'The scored cohort is a subset of all triggers and uses the score recorded at first publication. The AI comparison applies its review conditions within that scored cohort.',
	privateSubset:
		'The scored cohort is a subset of all triggers and uses the score recorded at first publication.',
	returns:
		'Mean net directional return and benchmark excess apply the entered round-trip cost and slippage as modeled deductions. Positive rate and excursions use gross directional returns.',
	tradeability:
		'Bearish results measure directional price movement without borrowing costs. Holding periods and signals can overlap, so results may share the same underlying price moves.',
	descriptive:
		'Close-to-close return measures price movement from the observed signal close and has its own available sample count.',
	sourceHash: 'Source hash',
	versions: 'Strategy and engine versions',
	strategy: 'Strategy',
	strategyVersion: 'Strategy version',
	engineVersion: 'Engine version',
	events: 'Events',
	saved: 'Saved comparisons',
	noSaved: 'There are no saved comparisons.',
	created: 'Saved (JST)',
	errors: {
		invalid_cohort_settings:
			'Use a valid date range and a cutoff in JST. Scores range from 0 to 100, and each cost ranges from 0 to 1,000 bps.',
		cohort_too_large: 'This date range contains too many events. Shorten the range and try again.',
		unavailable: 'The comparison could not be saved. Try again.'
	},
	sessions: (value: number) => `${value} trading session${value === 1 ? '' : 's'}`,
	eventCount: (value: number, formatted: string) => `${formatted} event${value === 1 ? '' : 's'}`
};

const ja: typeof en = {
	title: 'シグナル比較',
	back: 'ウォッチリスト分析',
	privateDescription: '公開済みの全シグナルと、保存されたスコア閾値を満たすシグナルを比較します。',
	description:
		'公開済みのウォッチリストシグナル全体、スコア条件を満たすシグナル、オフライン模擬レビューが支持したシグナルを比較します。',
	settings: '比較条件',
	from: '初回公開日の開始',
	to: '初回公開日の終了',
	asOf: '結果の基準日時（日本時間）',
	direction: '方向',
	directions: { all: 'すべての方向', bull: '強気', bear: '弱気' },
	scoreThreshold: 'スコア閾値',
	cost: '往復取引コスト（bps）',
	slippage: '往復スリッページ（bps）',
	run: '比較を実行',
	results: '比較結果',
	emptyResults: '比較を実行するか、保存済みのレポートを開いてください。',
	noEvents: 'この条件に一致する公開済みイベントはありません。',
	horizon: '保有期間',
	cohorts: {
		trigger: '全トリガー',
		trigger_score: 'トリガー＋スコア条件',
		trigger_score_ai: 'トリガー＋スコア条件＋AI（オフライン模擬）'
	},
	offlineMockCoverage: 'オフライン模擬レビューの判定内訳',
	offlineMockCoverageBasis: 'スコア条件を満たしたイベントの内訳です。',
	offlineMockUnavailable: 'この保存済みレポートにはAI比較が収録されていません。',
	offlineMockCounts: {
		timelySupportive: '寄り付き前に支持',
		timelyOther: '寄り付き前に支持以外',
		late: '寄り付き以降',
		unverifiedEntry: '寄り付き時刻を確認できない',
		noVerifiedReview: '確認済みレビューなし'
	},
	offlineMockTiming:
		'AIグループの対象は、初回公開時のシグナルそのものを根拠として引用し、日本市場の予定寄り付きより前に利用可能だった支持判定のレビューです。寄り付き時刻と同時に利用可能になったレビューは「寄り付き以降」に含めます。',
	offlineMockUnverified:
		'予定寄り付き時刻を確認できないイベントは、レビュー判定の内訳に別枠で表示します。初回シグナルとの対応を確認できない旧レビューや再レビューは「確認済みレビューなし」に含めます。',
	offlineMockScope:
		'同じ入力に同じ結果を返すオフライン模擬レビューで、比較処理がレビューの根拠を扱う流れを検証します。本番モデルの有効性はこのレポートの評価範囲外です。',
	coverage: '完了率',
	netMean: '費用控除後の平均方向別リターン（推計）',
	netMedian: '費用控除後のリターン中央値（推計）',
	netQuartiles: '第25〜第75百分位',
	benchmark: '費用控除後の平均ベンチマーク超過（推計）',
	benchmarkSamples: 'ベンチマークのサンプル数',
	positive: '費用控除前のプラス割合',
	grossMfe: '費用控除前の平均最大有利変動',
	grossMae: '費用控除前の平均最大不利変動',
	closeToClose: '終値間騰落率の平均（参考）',
	closeToCloseSamples: '終値間騰落率のサンプル数',
	detailed: '詳細統計',
	pending: '未確定',
	unfilled: '未約定',
	missing: '欠損',
	censored: '評価対象外',
	asOfCaption: '結果の基準日時（日本時間）',
	method: '比較方法とデータの出所',
	firstPublication:
		'指定期間には、日本時間で各イベントが初めて公開された日を含めます。基準日時までに公開されたイベントと評価済みの結果を使用します。',
	subset:
		'スコア条件付きのグループは全トリガーの一部です。初回公開時に記録されたスコアを使います。AI比較はこのグループにレビュー条件を適用します。',
	privateSubset:
		'スコア条件付きのグループは全トリガーの一部です。初回公開時に記録されたスコアを使います。',
	returns:
		'費用控除後の方向別リターンとベンチマーク超過には、入力した往復取引コストとスリッページを推計費用として適用します。プラス割合と有利・不利変動は費用控除前の値です。',
	tradeability:
		'弱気の結果は借株料を含まない方向別の価格変動です。保有期間やシグナルが重なる場合、同じ価格変動が複数の結果に含まれます。',
	descriptive:
		'参考の終値間騰落率は、シグナル観測時の終値からの価格変動です。この指標には独自のサンプル数があります。',
	sourceHash: 'データのハッシュ',
	versions: '戦略とエンジンのバージョン',
	strategy: '戦略',
	strategyVersion: '戦略バージョン',
	engineVersion: 'エンジンバージョン',
	events: 'イベント数',
	saved: '保存済みの比較',
	noSaved: '保存済みの比較はありません。',
	created: '保存日時（日本時間）',
	errors: {
		invalid_cohort_settings:
			'日付と日本時間の基準日時を確認し、スコアは0〜100、各費用は0〜1,000 bpsで指定してください。',
		cohort_too_large: '指定期間のイベント数が上限を超えました。期間を短くして再度お試しください。',
		unavailable: '比較を保存できませんでした。もう一度お試しください。'
	},
	sessions: (value) => `${value}取引日`,
	eventCount: (_value, formatted) => `${formatted}件のイベント`
};

export const cohortMessages = { en, ja };

const holdoutEn = {
	title: 'Chronological holdout',
	description: 'Evaluate the saved comparison on training, validation, and test periods.',
	validationFrom: 'Validation start',
	testFrom: 'Test start',
	gap: 'Gap (trading sessions)',
	defaultDates: 'Leave the start dates blank to use the default split.',
	run: 'Run holdout',
	results: 'Chronological holdout results',
	folds: { train: 'Training', validation: 'Validation', test: 'Test' },
	decisions: 'Decisions',
	decisionBefore: 'Decisions before (JST)',
	decisionDates: 'Decision dates',
	labelAsOf: 'Outcome cutoff (JST)',
	cohort: 'Inclusion criteria',
	purged: 'Purged',
	unverified: 'Unverified',
	completed: 'Completed',
	bench: 'Net benchmark excess',
	coverage: 'Coverage',
	meanNet: 'Mean net return',
	issues: 'Outcome evidence',
	purgeHint: 'Purged outcomes extend past the period’s cutoff and are excluded from its metrics.',
	evidence: {
		sourceEvents: 'Source events',
		verified: 'Verified decisions',
		unverifiedPublication: 'Unverified publication',
		unverifiedEntry: 'Unverified entry',
		outsideWindow: 'Outside the decision period'
	},
	embargoes: 'Gaps before evaluation',
	gapEvents: 'Decisions in gap',
	calendarHash: 'Calendar hash',
	saved: 'Saved holdout runs',
	open: 'Open report',
	pages: 'Saved holdout pages',
	latest: 'Latest holdouts',
	older: 'Older holdouts',
	invalidRange: 'Choose trading dates in order and leave enough trading sessions for the gap.',
	invalidLink: 'Select a valid holdout and its saved comparison.',
	invalidCursor: 'Open a holdout page from the selected comparison.',
	notFound: 'Holdout report not found for this comparison.',
	unavailable: 'The holdout could not be loaded or saved. Try again.'
};

const holdoutJa: typeof holdoutEn = {
	title: '時系列ホールドアウト',
	description: '保存済みの比較を学習・検証・テストの期間に分けて評価します。',
	validationFrom: '検証期間の開始日',
	testFrom: 'テスト期間の開始日',
	gap: '間隔（取引日数）',
	defaultDates: '開始日を空欄にすると既定の分割を使います。',
	run: 'ホールドアウトを実行',
	results: '時系列ホールドアウトの結果',
	folds: { train: '学習', validation: '検証', test: 'テスト' },
	decisions: '判定数',
	decisionBefore: '判定はこの時刻より前（日本時間）',
	decisionDates: '判定の対象期間',
	labelAsOf: '結果の判定締切（日本時間）',
	cohort: '採用条件',
	purged: '除外',
	unverified: '確認できない結果',
	completed: '完了',
	bench: '費用控除後のベンチマーク超過',
	coverage: '完了率',
	meanNet: '費用控除後の平均リターン',
	issues: '評価に使った根拠',
	purgeHint: '各期間の締切をまたぐ結果は、その期間の集計から除外します。',
	evidence: {
		sourceEvents: '元のイベント数',
		verified: '確認済みの判定',
		unverifiedPublication: '公開を確認できない',
		unverifiedEntry: 'エントリーを確認できない',
		outsideWindow: '判定対象期間外'
	},
	embargoes: '評価前の間隔',
	gapEvents: '間隔内の判定数',
	calendarHash: '取引日カレンダーのハッシュ',
	saved: '保存したホールドアウト実行',
	open: 'レポートを開く',
	pages: '保存したホールドアウトのページ',
	latest: '最新のホールドアウトへ',
	older: '過去のホールドアウトへ',
	invalidRange: '間隔を確保できるように、取引日を順番に指定してください。',
	invalidLink: '有効なホールドアウトと元の保存済み比較を指定してください。',
	invalidCursor: '選択した比較からホールドアウトのページを開いてください。',
	notFound: 'この比較に対応するホールドアウトのレポートが見つかりません。',
	unavailable: 'ホールドアウトを読み込み、または保存できませんでした。もう一度お試しください。'
};

export const holdoutMessages = { en: holdoutEn, ja: holdoutJa };

const walkForwardEn = {
	title: 'Walk-forward evaluation',
	description:
		'Save fixed rules for a historical replay of this comparison, then evaluate the saved plan.',
	cadence:
		'Each window uses 120 training sessions, a two-session gap, and 20 forward sessions. The last forward window is the terminal test.',
	create: 'Save walk-forward plan',
	evaluate: 'Evaluate saved plan',
	open: 'Open saved plan',
	planSaved: 'Walk-forward plan saved.',
	evaluationSaved: 'Walk-forward evaluation saved.',
	invalidLink: 'Select a valid walk-forward plan and its saved comparison.',
	notFound: 'Walk-forward plan not found for this comparison.',
	unavailable: 'The walk-forward plan could not be loaded or saved. Try again.',
	legacySource:
		'Run the comparison again with the same dates and settings to save it in the current format.',
	shortRange:
		'Choose a comparison with at least 182 consecutive JP trading sessions and a cutoff at or after the last decision session closes.',
	windows: 'Planned windows',
	window: 'Window',
	leading: 'Unused leading sessions',
	training: 'Training',
	gapStart: 'Training gap starts',
	earlyCutoff: 'Training outcomes available before (JST)',
	forward: 'Forward decisions',
	forwardCutoff: 'Forward outcomes as of (JST)',
	trainingDecisions: 'Training decisions',
	forwardDecisions: 'Forward decision count',
	validationWindow: (index: string) => `Validation window ${index}`,
	terminal: 'Terminal test',
	validationAggregate: 'Validation aggregate',
	validationHint:
		'Each event and horizon counts once across the validation windows. The terminal test is reported separately.',
	cutoffHint:
		'Training uses outcomes witnessed before its gap opens. Every forward window uses the saved comparison cutoff. Holding periods can overlap, so returns across windows can be dependent.',
	rulesHint: 'All windows use the same three criteria and inherited settings.',
	createdAt: 'Plan saved at (JST)',
	planId: 'Plan ID',
	inherited: 'Inherited comparison settings',
	details: 'Window details',
	trainingResults: 'Training outcomes',
	forwardResults: 'Forward outcomes'
};

const walkForwardJa: typeof walkForwardEn = {
	title: 'ウォークフォワード評価',
	description:
		'保存済みの比較を過去データで再現します。まず固定した計画を保存し、続いてその計画を評価します。',
	cadence:
		'各期間は学習120取引日、間隔2取引日、先行評価20取引日で構成します。最後の先行評価期間が最終テストです。',
	create: 'ウォークフォワード計画を保存',
	evaluate: '保存済み計画を評価',
	open: '保存済み計画を開く',
	planSaved: 'ウォークフォワード計画を保存しました。',
	evaluationSaved: 'ウォークフォワード評価を保存しました。',
	invalidLink: '有効なウォークフォワード計画と元の保存済み比較を指定してください。',
	notFound: 'この比較に対応するウォークフォワード計画が見つかりません。',
	unavailable:
		'ウォークフォワード計画を読み込み、または保存できませんでした。もう一度お試しください。',
	legacySource: '同じ日付と設定で比較をもう一度実行し、現在の形式で保存してください。',
	shortRange:
		'連続する日本市場の取引日が182日以上あり、結果の基準日時が最後の判定日の引け以降となる比較を選んでください。',
	windows: '計画した期間',
	window: '期間',
	leading: '対象に含めない先頭の取引日数',
	training: '学習期間',
	gapStart: '学習後の間隔の開始日',
	earlyCutoff: '学習結果を使用できる締切（日本時間）',
	forward: '先行評価の判定期間',
	forwardCutoff: '先行評価の結果の基準日時（日本時間）',
	trainingDecisions: '学習期間の判定数',
	forwardDecisions: '先行評価の判定数',
	validationWindow: (index: string) => `検証期間 ${index}`,
	terminal: '最終テスト',
	validationAggregate: '検証期間の集計',
	validationHint:
		'検証期間の集計では、同じイベントと保有期間の組み合わせを1回だけ数えます。最終テストの結果は別に表示します。',
	cutoffHint:
		'学習には、間隔の初日の寄り付きより前に確認済みの結果を使います。すべての先行評価に元の比較の基準日時を適用します。保有期間が重なると、期間ごとのリターンには同じ値動きが含まれます。',
	rulesHint: 'すべての期間に、元の比較の設定と同じ3つの採用条件を適用します。',
	createdAt: '計画の保存日時（日本時間）',
	planId: '計画 ID',
	inherited: '元の比較の設定',
	details: '期間ごとの詳細',
	trainingResults: '学習期間の結果',
	forwardResults: '先行評価の結果'
};

export const walkForwardMessages = { en: walkForwardEn, ja: walkForwardJa };
