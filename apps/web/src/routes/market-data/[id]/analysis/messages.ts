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
		scoring: 'Scores',
		eligible: 'Eligible for scoring',
		excluded: 'Excluded from scoring',
		queueError: {
			invalidDate: 'Choose a valid trading date.',
			invalidBenchmark: 'Choose TOPIX or leave the benchmark blank.',
			benchmarkNotReady: 'Confirmed TOPIX history is needed for this trading date.',
			notReady: 'Confirmed history is needed for this trading date.',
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
		scoring: 'スコア',
		eligible: 'スコアリング対象',
		excluded: 'スコアリング対象外',
		queueError: {
			invalidDate: '有効な取引日を選んでください。',
			invalidBenchmark: 'ベンチマークは TOPIX または「なし」を選んでください。',
			benchmarkNotReady: 'この取引日の分析には、確認済みの TOPIX の価格履歴が必要です。',
			notReady: 'この取引日の分析には、確認済みの価格履歴が必要です。',
			unavailable: '分析ストレージを利用できません。時間をおいて再試行してください。'
		}
	}
} as const;
