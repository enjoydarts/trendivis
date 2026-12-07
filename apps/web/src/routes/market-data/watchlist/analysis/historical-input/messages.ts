export const replayMessages = {
	en: {
		title: 'Historical replay inputs',
		back: 'Historical roster',
		intro: 'Freeze the JP roster and price revisions that were verified by a decision cutoff.',
		settings: 'Decision frame',
		session: 'Trading date',
		asOf: 'Decision cutoff (JST)',
		cutoffHelp: "Choose a time from 90 minutes after the close until the next session's open.",
		codes: 'J-Quants codes',
		codeHelp:
			'Enter up to five codes separated by commas or spaces. Replay also needs verified TOPIX history saved by the cutoff.',
		prepare: 'Freeze selection',
		frame: 'Saved decision frame',
		progress: 'Series processed',
		seriesProgress: 'Verified sessions',
		witnessed: 'Capture verified at (JST)',
		code: 'Code',
		instrument: 'Instrument',
		state: 'Status',
		topix: 'TOPIX benchmark',
		advance: 'Continue preparation',
		download: 'Download worker input',
		saved: 'Recent frames',
		noSaved: 'No historical frames have been saved.',
		source: 'Capture checksum',
		statuses: {
			pending: 'Preparing',
			queued: 'Queued',
			ready: 'Ready',
			excluded: 'Excluded',
			unavailable: 'Unavailable'
		},
		reasons: {
			not_in_master: 'Code absent from the captured master',
			unsupported_instrument: 'Outside supported instruments',
			no_indexed_price: 'No indexed price for the selected date',
			no_eligible_stocks: 'No selected stocks qualify for replay',
			benchmark_unavailable: 'Verified TOPIX history is unavailable',
			calendar_unavailable: 'Calendar unavailable',
			session_closed: 'No trading session on this date',
			waiting_for_close: 'Price confirmation window is still open',
			calendar_history_short: 'Calendar history is too short',
			confirmed_history_short: 'Insufficient verified price history',
			history_read_limit: 'History exceeds the artifact read limit',
			adjustment_unverified: 'Split adjustment could not be verified'
		},
		errors: {
			invalid_historical_replay:
				'Choose a JP trading date, a cutoff before the next open, and up to five valid codes.',
			historical_capture_unavailable:
				'No complete capture was verified for this date by the requested cutoff.',
			unavailable: 'The replay input could not be processed. Try again.'
		}
	},
	ja: {
		title: '履歴再生の入力',
		back: '過去の銘柄マスター',
		intro: '判断締切までに確認できた日本株の銘柄構成と価格版を固定します。',
		settings: '判断時点の設定',
		session: '取引日',
		asOf: '判断締切（日本時間）',
		cutoffHelp: '取引終了の90分後から、翌営業日の寄り付き前までの時刻を指定します。',
		codes: 'J-Quants銘柄コード',
		codeHelp:
			'銘柄コードを5件まで、カンマか空白で区切って入力します。締切までに保存と確認が済んだTOPIXの履歴も必要です。',
		prepare: '対象を固定',
		frame: '保存済みの判断時点',
		progress: '準備済み系列',
		seriesProgress: '確認済みの取引日',
		witnessed: '収集の確認日時（日本時間）',
		code: '銘柄コード',
		instrument: '銘柄名',
		state: '状態',
		topix: '比較用のTOPIX',
		advance: '準備を進める',
		download: 'ワーカー入力をダウンロード',
		saved: '最近の保存入力',
		noSaved: '保存した履歴再生入力はありません。',
		source: '収集結果のチェックサム',
		statuses: {
			pending: '準備中',
			queued: '未処理',
			ready: '準備完了',
			excluded: '対象外',
			unavailable: '利用不可'
		},
		reasons: {
			not_in_master: '当日の銘柄マスターに記録なし',
			unsupported_instrument: '対応銘柄の対象外',
			no_indexed_price: '指定日の索引済み価格なし',
			no_eligible_stocks: '再生条件を満たす選択銘柄なし',
			benchmark_unavailable: '確認済みのTOPIX履歴なし',
			calendar_unavailable: '取引カレンダーを確認できない',
			session_closed: '指定日は休場',
			waiting_for_close: '価格の確認可能時刻より前',
			calendar_history_short: '取引カレンダーの期間が不足',
			confirmed_history_short: '確認済みの価格履歴が不足',
			history_read_limit: '価格履歴が読み取り上限を超過',
			adjustment_unverified: '株式分割の調整を確認できない'
		},
		errors: {
			invalid_historical_replay:
				'取引日、翌営業日の寄り付き前の締切、5件以内の銘柄コードを確認してください。',
			historical_capture_unavailable: '指定日の収集完了を、設定した締切までに確認できません。',
			unavailable: '入力を準備できませんでした。再試行してください。'
		}
	}
};
