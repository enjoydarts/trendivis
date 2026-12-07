export const privateAnalysisMessages = {
	en: {
		title: 'Private offline analysis',
		description: 'Choose a trading date and run the analysis with the local worker.',
		session: 'Trading date',
		benchmark: 'Benchmark',
		benchmarkOption: 'Benchmark (optional)',
		noBenchmark: 'None',
		queue: 'Queue offline analysis',
		run: 'Analysis run',
		runId: 'Run ID',
		runStatus: {
			queued: 'Queued',
			active: 'Running',
			complete: 'Complete',
			partial: 'Partially complete',
			failed: 'Failed'
		},
		refresh: 'Refresh status',
		retry: 'Retry analysis',
		workerStart: 'Worker may start at',
		command: 'Local worker command',
		copy: 'Copy command',
		copied: 'Command copied.',
		copyManually: 'Select and copy the command.',
		inputCutoff: 'Input data as of',
		features: 'Indicators',
		relative20: '20-session relative strength (percentage points)',
		relative60: '60-session relative strength (percentage points)',
		scoring: 'Scores',
		eligible: 'Eligible for scoring',
		excluded: 'Excluded from scoring',
		usInvalidBenchmark: 'Choose SOX, S&P 500, or leave the benchmark blank.',
		usBenchmarkNotReady:
			'Confirmed history for the selected benchmark is needed for this trading date.',
		usRawTurnoverUnavailable:
			'Verified raw EODHD price and volume are unavailable for the liquidity check.',
		split: {
			title: 'Split coverage for analysis',
			check: 'Check split coverage',
			requiredRange: (sessions: string) => `Required trading date range (${sessions} sessions)`,
			observationRange: 'Saved observation range',
			observedAt: 'Observed at',
			eventCount: 'Split events reported',
			confirmedAt: 'Confirmed at',
			retrieve: 'Open chart and split history',
			missing:
				'Fetch and save split history from the chart for the full analysis range, then check coverage again.',
			empty:
				'This saved observation returned zero split events. An empty response alone does not establish full date coverage.',
			instructions:
				'Before confirming, independently verify that EODHD provides authoritative split history for the full saved observation range, including all trading dates required for analysis.',
			attest: 'I checked that the saved split observation covers the full analysis range',
			confirm: 'Confirm split coverage',
			confirmed: 'Split coverage confirmed.',
			error: {
				invalid: 'Check the coverage confirmation and try again.',
				stale: 'The saved observation or trading range has changed. Check split coverage again.',
				unavailable: 'Split coverage storage is unavailable. Try again later.'
			}
		},
		queueError: {
			invalidDate: 'Choose a valid trading date.',
			invalidBenchmark: 'Choose TOPIX or leave the benchmark blank.',
			benchmarkNotReady: 'Confirmed TOPIX history is needed for this trading date.',
			notReady: 'Confirmed history is needed for this trading date.',
			purged: 'This run was permanently deleted. New analysis requires a distinct saved input.',
			unavailable: 'Analysis storage is unavailable. Try again later.'
		}
	},
	ja: {
		title: '非公開のオフライン分析',
		description: '取引日を選び、ローカルワーカーで分析を実行します。',
		session: '取引日',
		benchmark: 'ベンチマーク',
		benchmarkOption: 'ベンチマーク（任意）',
		noBenchmark: 'なし',
		queue: 'オフライン分析を登録',
		run: '分析の実行状況',
		runId: '実行 ID',
		runStatus: {
			queued: '実行待ち',
			active: '実行中',
			complete: '完了',
			partial: '一部完了',
			failed: '失敗'
		},
		refresh: '実行状況を更新',
		retry: '分析を再試行',
		workerStart: 'ワーカーの実行再開可能時刻',
		command: 'ローカルワーカーのコマンド',
		copy: 'コマンドをコピー',
		copied: 'コマンドをコピーしました。',
		copyManually: 'コマンドを選択してコピーしてください。',
		inputCutoff: '入力データの基準時刻',
		features: 'テクニカル指標',
		relative20: '20取引日の相対パフォーマンス（ポイント）',
		relative60: '60取引日の相対パフォーマンス（ポイント）',
		scoring: 'スコア',
		eligible: 'スコアリング対象',
		excluded: 'スコアリング対象外',
		usInvalidBenchmark: 'ベンチマークは SOX、S&P 500、または「なし」を選んでください。',
		usBenchmarkNotReady: 'この取引日には、選択したベンチマークの確認済み価格履歴が必要です。',
		usRawTurnoverUnavailable:
			'流動性の判定に必要な、確認済みの EODHD の未調整価格と出来高を利用できません。',
		split: {
			title: '分析用の株式分割履歴',
			check: '分割履歴の対象期間を確認',
			requiredRange: (sessions: string) => `分析に必要な取引期間（${sessions}取引日）`,
			observationRange: '保存済み履歴の対象期間',
			observedAt: '観測日時',
			eventCount: '取得した分割イベント数',
			confirmedAt: '確認日時',
			retrieve: 'チャートと分割履歴を開く',
			missing:
				'チャートから分析に必要な全期間の分割履歴を取得して保存し、対象期間を再確認してください。',
			empty:
				'保存した履歴の分割イベントは0件です。0件という結果だけでは、全期間が対象になっていることを確認できません。',
			instructions:
				'確認する前に、分析に必要な取引日を含む保存済み履歴の全期間について、EODHD が正式な分割履歴を提供していることを別途確かめてください。',
			attest: '保存済みの分割履歴が分析に必要な全期間を含むことを確認しました',
			confirm: '分割履歴の対象期間を確定',
			confirmed: '分割履歴の対象期間を確認しました。',
			error: {
				invalid: '確認項目を見直してから、もう一度お試しください。',
				stale: '保存済み履歴または対象期間が変わりました。分割履歴の対象期間を再確認してください。',
				unavailable: '分割履歴の対象期間を確認できません。時間をおいて再試行してください。'
			}
		},
		queueError: {
			invalidDate: '有効な取引日を選んでください。',
			invalidBenchmark: 'ベンチマークは TOPIX または「なし」を選んでください。',
			benchmarkNotReady: 'この取引日の分析には、確認済みの TOPIX の価格履歴が必要です。',
			notReady: 'この取引日の分析には、確認済みの価格履歴が必要です。',
			purged:
				'この実行は完全に削除されました。新しく分析するには、異なる入力データを保存してください。',
			unavailable: '分析ストレージを利用できません。時間をおいて再試行してください。'
		}
	}
} as const;

export const privateBenchmarkLabels = {
	en: {
		'jquants:TOPIX': 'TOPIX',
		'eodhd:INDX:SOX': 'PHLX Semiconductor Index (SOX)',
		'eodhd:INDX:GSPC': 'S&P 500 (SPX)'
	},
	ja: {
		'jquants:TOPIX': 'TOPIX',
		'eodhd:INDX:SOX': 'フィラデルフィア半導体株指数（SOX）',
		'eodhd:INDX:GSPC': 'S&P 500（SPX）'
	}
} as const;
