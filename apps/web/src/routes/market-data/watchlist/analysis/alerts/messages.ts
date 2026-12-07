export const watchlistAlertMessages = {
	en: {
		title: 'Watchlist alert journal',
		back: 'Watchlist analysis',
		description:
			'Review alert eligibility and mock delivery for published Japanese watchlist signals.',
		settings: 'Mock delivery settings',
		enable: 'Enable mock delivery',
		enabled: 'Mock delivery enabled',
		disabled: 'Mock delivery disabled',
		dailyLimit: 'Daily delivery limit',
		policy: 'The daily limit uses Japan time. Mock delivery pauses from 22:00 to 07:00 JST.',
		save: 'Save mock delivery settings',
		journal: 'Alert history',
		refresh: 'Refresh history',
		advance: 'Advance mock processing',
		newest: 'Newest alerts',
		older: 'Older alerts',
		pagination: 'Alert history pages',
		empty: 'No alerts have been recorded yet.',
		emptyPage: 'No older alerts.',
		signal: 'Signal',
		published: 'First published (JST)',
		state: 'Status',
		reason: 'Reason',
		attempts: 'Attempts',
		retryAt: 'Next retry (JST)',
		deliveredAt: 'Mock delivery (JST)',
		status: {
			pending: 'Ready',
			retrying: 'Retrying',
			suppressed: 'Suppressed',
			leased: 'Processing',
			delivered: 'Mock delivered',
			failed: 'Failed'
		},
		reasons: {
			stale: 'The signal expired before delivery.',
			not_ranked: 'The signal has no matching candidate in the ranking.',
			not_strong: 'The signal did not meet the alert grade threshold.',
			conflict: 'The ranking contains conflicting directions for this symbol.',
			cooldown: 'A recent alert for the same symbol, strategy, and direction started a cooldown.',
			daily_limit: 'The daily mock delivery limit was reached.',
			calendar_unavailable: 'The trading calendar is unavailable for this signal.',
			publication_unavailable: 'The original published ranking is unavailable.',
			disabled: 'Mock delivery was disabled.',
			delivery_retry: 'Mock delivery encountered a temporary failure.',
			delivery_failed: 'Mock delivery failed after the allowed attempts.',
			lease_expired: 'The processing attempt expired.'
		},
		unknownReason: 'This alert has an unavailable reason.',
		errors: {
			invalid_cursor: 'This history page is unavailable. Open the newest alerts.',
			invalid_settings: 'Enter a whole-number daily limit between 1 and 50.',
			unavailable: 'Alert history or settings are temporarily unavailable. Try again later.'
		},
		notices: {
			saved: 'Mock delivery settings saved.',
			advanced: 'Alert history updated.',
			idle: 'No alert was processed.'
		}
	},
	ja: {
		title: 'ウォッチリスト通知履歴',
		back: 'ウォッチリスト分析',
		description: '日本銘柄のウォッチリストで公開されたシグナルの通知判定と模擬配信を確認します。',
		settings: '模擬配信設定',
		enable: '模擬配信を有効にする',
		enabled: '模擬配信は有効です',
		disabled: '模擬配信は無効です',
		dailyLimit: '1日の配信上限',
		policy: '1日の上限は日本時間で集計します。22時から翌朝7時までは模擬配信を休止します。',
		save: '模擬配信設定を保存',
		journal: '通知履歴',
		refresh: '履歴を更新',
		advance: '模擬処理を進める',
		newest: '最新の通知',
		older: '古い通知',
		pagination: '通知履歴のページ',
		empty: '記録された通知はまだありません。',
		emptyPage: 'これより古い通知はありません。',
		signal: 'シグナル',
		published: '初回公開（日本時間）',
		state: '状態',
		reason: '理由',
		attempts: '試行回数',
		retryAt: '次回再試行（日本時間）',
		deliveredAt: '模擬配信（日本時間）',
		status: {
			pending: '配信待ち',
			retrying: '再試行待ち',
			suppressed: '配信見送り',
			leased: '処理中',
			delivered: '模擬配信済み',
			failed: '配信失敗'
		},
		reasons: {
			stale: '配信前にシグナルの有効期限が切れました。',
			not_ranked: 'ランキングにこのシグナルに対応する候補がありません。',
			not_strong: 'シグナルの評価が通知の基準に達していません。',
			conflict: 'ランキングにこの銘柄の相反する方向が含まれています。',
			cooldown: '同じ銘柄・戦略・方向で最近通知があり、次の通知までの待機期間中です。',
			daily_limit: '1日の模擬配信上限に達しました。',
			calendar_unavailable: 'このシグナルの取引日カレンダーを利用できません。',
			publication_unavailable: '初回公開時のランキングを利用できません。',
			disabled: '模擬配信は無効でした。',
			delivery_retry: '模擬配信で一時的なエラーが発生しました。',
			delivery_failed: '上限回数まで試行しましたが、模擬配信できませんでした。',
			lease_expired: '処理の制限時間を超えました。'
		},
		unknownReason: 'この通知の理由を確認できません。',
		errors: {
			invalid_cursor: 'このページを表示できません。最新の通知を開いてください。',
			invalid_settings: '1日の上限は1から50までの整数で指定してください。',
			unavailable: '通知履歴または設定を一時的に利用できません。時間をおいて再試行してください。'
		},
		notices: {
			saved: '模擬配信設定を保存しました。',
			advanced: '通知履歴を更新しました。',
			idle: '処理された通知はありません。'
		}
	}
} as const;
