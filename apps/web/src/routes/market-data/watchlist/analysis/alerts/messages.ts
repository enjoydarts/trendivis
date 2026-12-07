export const watchlistAlertMessages = {
	en: {
		title: 'Watchlist alert journal',
		back: 'Watchlist analysis',
		description: 'Review alert eligibility and delivery for published Japanese watchlist signals.',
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
			invalid_settings:
				'Choose a delivery cadence and enter a whole-number daily limit between 1 and 50.',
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
		description: '日本銘柄のウォッチリストで公開されたシグナルの通知判定と配信を確認します。',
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
			invalid_settings: '配信頻度を選択し、1日の上限を1〜50の整数で指定してください。',
			unavailable: '通知履歴または設定を一時的に利用できません。時間をおいて再試行してください。'
		},
		notices: {
			saved: '模擬配信設定を保存しました。',
			advanced: '通知履歴を更新しました。',
			idle: '処理された通知はありません。'
		}
	}
} as const;

const discordEn = {
	settings: 'Discord delivery settings',
	history: 'Discord delivery history',
	credential: 'Discord webhook URL',
	credentialHelp: 'Trendivis encrypts the webhook URL before saving it.',
	configured: 'Webhook saved',
	unconfigured: 'No webhook saved',
	saveDestination: 'Save webhook',
	replaceDestination: 'Replace webhook',
	removeDestination: 'Remove webhook',
	pausedOnChange: 'Replacing or removing a webhook pauses Discord delivery.',
	enable: 'Enable Discord delivery',
	sharing: 'Allow sending selected signal details to Discord',
	sharingDetails:
		'Discord receives the symbol, market, strategy, signal direction and timestamps, score, grade, rank, watchlist coverage totals, up to three score components, and a link to the saved ranking.',
	dailyLimit: 'Daily Discord delivery limit',
	savePolicy: 'Save Discord delivery settings',
	enabled: 'Discord delivery enabled',
	paused: 'Discord delivery paused',
	verify: 'Verify with a passkey to change Discord settings.',
	httpsRequired: 'Live Discord delivery requires an HTTPS installation outside localhost.',
	advance: 'Advance Discord delivery',
	refresh: 'Refresh Discord history',
	newest: 'Newest Discord alerts',
	older: 'Older Discord alerts',
	pages: 'Discord history pages',
	empty: 'No Discord delivery attempts have been recorded yet.',
	emptyPage: 'No older Discord alerts.',
	uncertain: 'Delivery uncertain',
	uncertainHelp:
		'Discord may have received this alert. Automatic retries stop when delivery cannot be confirmed.',
	delivered: 'Delivered',
	deliveredAt: 'Discord delivery (JST)',
	rateLimitedUntil: 'Discord rate limit until (JST)',
	activatedAt: 'Discord enabled at (JST)',
	messageId: 'Discord message ID',
	reasons: {
		daily_limit: 'The daily Discord delivery limit was reached.',
		disabled: 'Discord delivery was paused.',
		delivery_retry: 'Discord delivery encountered a temporary failure.',
		delivery_failed: 'Discord delivery failed.'
	},
	errors: {
		fresh_passkey_required: 'Verify with your passkey and try again.',
		destination_invalid: 'Enter a valid Discord webhook URL.',
		stale_destination: 'The destination changed. Reload this page and review the sharing settings.',
		policy_invalid:
			'Choose a delivery cadence and use a whole-number daily limit from 1 to 50. Enabling delivery requires a saved webhook and sharing permission.',
		vault_unavailable: 'The Discord credential vault is temporarily unavailable.',
		delivery_unavailable: 'Discord delivery is paused or unavailable on this installation.',
		invalid_cursor: 'This Discord history page is unavailable. Open the newest Discord alerts.',
		unavailable: 'Discord delivery settings or history are temporarily unavailable.'
	},
	notices: {
		destination_saved: 'Discord webhook saved.',
		destination_removed: 'Discord webhook removed.',
		policy_saved: 'Discord delivery settings saved.',
		advanced: 'Discord delivery history updated.',
		idle: 'No Discord alert was processed.'
	}
};

const discordJa: typeof discordEn = {
	settings: 'Discord 配信設定',
	history: 'Discord 配信履歴',
	credential: 'Discord Webhook URL',
	credentialHelp: 'Trendivis は Webhook URL を暗号化して保存します。',
	configured: 'Webhook を保存済み',
	unconfigured: 'Webhook は未保存',
	saveDestination: 'Webhook を保存',
	replaceDestination: 'Webhook を置き換える',
	removeDestination: 'Webhook を削除',
	pausedOnChange: 'Webhook を置き換えたり削除したりすると、Discord 配信が一時停止します。',
	enable: 'Discord 配信を有効にする',
	sharing: '選択されたシグナルの情報を Discord に送信することを許可する',
	sharingDetails:
		'銘柄コード、市場、戦略、シグナルの方向と日時、スコア、評価、順位、対象銘柄の集計、最大3項目のスコア内訳、保存済みランキングへのリンクを Discord に送信します。',
	dailyLimit: 'Discord の1日あたりの配信上限',
	savePolicy: 'Discord 配信設定を保存',
	enabled: 'Discord 配信は有効です',
	paused: 'Discord 配信は停止中です',
	verify: 'Discord 設定を変更するには、パスキーで本人確認を行ってください。',
	httpsRequired: 'Discord への実配信には、localhost 以外の HTTPS 環境が必要です。',
	advance: 'Discord 配信を進める',
	refresh: 'Discord 配信履歴を更新',
	newest: '最新の Discord 通知',
	older: '過去の Discord 通知',
	pages: 'Discord 配信履歴のページ',
	empty: 'Discord への配信試行はまだ記録されていません。',
	emptyPage: 'これより前の Discord 通知はありません。',
	uncertain: '配信を確認できない',
	uncertainHelp:
		'Discord に届いている可能性があります。配信を確認できない場合、自動再試行は停止します。',
	delivered: '配信済み',
	deliveredAt: 'Discord 配信日時（日本時間）',
	rateLimitedUntil: 'Discord の送信制限解除時刻（日本時間）',
	activatedAt: 'Discord を有効にした日時（日本時間）',
	messageId: 'Discord メッセージID',
	reasons: {
		daily_limit: 'Discord の1日あたりの配信上限に達しました。',
		disabled: 'Discord 配信が停止されました。',
		delivery_retry: 'Discord 配信で一時的なエラーが発生しました。',
		delivery_failed: 'Discord 配信に失敗しました。'
	},
	errors: {
		fresh_passkey_required: 'パスキーで本人確認してから、もう一度お試しください。',
		destination_invalid: '有効な Discord Webhook URL を入力してください。',
		stale_destination:
			'配信先が変更されました。このページを再読み込みし、共有設定を確認してください。',
		policy_invalid:
			'配信頻度を選択し、1日あたりの上限は1〜50の整数で入力してください。配信を有効にするには、Webhook の保存と共有の許可が必要です。',
		vault_unavailable: 'Discord の認証情報を一時的に利用できません。',
		delivery_unavailable: 'Discord 配信は停止中か、この環境では利用できません。',
		invalid_cursor: 'この Discord 配信履歴は表示できません。最新の Discord 通知を開いてください。',
		unavailable: 'Discord の配信設定または履歴を一時的に利用できません。'
	},
	notices: {
		destination_saved: 'Discord Webhook を保存しました。',
		destination_removed: 'Discord Webhook を削除しました。',
		policy_saved: 'Discord 配信設定を保存しました。',
		advanced: 'Discord 配信履歴を更新しました。',
		idle: '処理された Discord 通知はありません。'
	}
};

export const discordAlertMessages = { en: discordEn, ja: discordJa };

const telegramEn: typeof discordEn = {
	settings: 'Telegram delivery settings',
	history: 'Telegram delivery history',
	credential: 'Telegram bot token',
	credentialHelp:
		'Create a bot with BotFather, start a conversation with the bot, and enter your numeric chat ID. Trendivis encrypts the saved destination.',
	configured: 'Telegram destination saved',
	unconfigured: 'No Telegram destination saved',
	saveDestination: 'Save Telegram destination',
	replaceDestination: 'Replace Telegram destination',
	removeDestination: 'Remove Telegram destination',
	pausedOnChange: 'Replacing or removing the destination pauses Telegram delivery.',
	enable: 'Enable Telegram delivery',
	sharing: 'Allow sending selected signal details to Telegram',
	sharingDetails:
		'Telegram receives the symbol, market, strategy, signal direction and timestamps, score, grade, rank, watchlist coverage totals, up to three score components, and a link to the saved ranking.',
	dailyLimit: 'Daily Telegram delivery limit',
	savePolicy: 'Save Telegram delivery settings',
	enabled: 'Telegram delivery enabled',
	paused: 'Telegram delivery paused',
	verify: 'Verify with a passkey to change Telegram settings.',
	httpsRequired: 'Live Telegram delivery requires an HTTPS installation outside localhost.',
	advance: 'Advance Telegram delivery',
	refresh: 'Refresh Telegram history',
	newest: 'Newest Telegram alerts',
	older: 'Older Telegram alerts',
	pages: 'Telegram history pages',
	empty: 'No Telegram delivery attempts have been recorded yet.',
	emptyPage: 'No older Telegram alerts.',
	uncertain: 'Delivery uncertain',
	uncertainHelp:
		'Telegram may have received this alert. Automatic retries stop when delivery cannot be confirmed.',
	delivered: 'Delivered',
	deliveredAt: 'Telegram delivery (JST)',
	rateLimitedUntil: 'Telegram rate limit until (JST)',
	activatedAt: 'Telegram enabled at (JST)',
	messageId: 'Telegram message ID',
	reasons: {
		daily_limit: 'The daily Telegram delivery limit was reached.',
		disabled: 'Telegram delivery was paused.',
		delivery_retry: 'Telegram delivery encountered a temporary failure.',
		delivery_failed: 'Telegram delivery failed.'
	},
	errors: {
		fresh_passkey_required: 'Verify with your passkey and try again.',
		destination_invalid: 'Enter a valid bot token and numeric Telegram chat ID.',
		stale_destination: 'The destination changed. Reload this page and review the sharing settings.',
		policy_invalid:
			'Choose a delivery cadence and use a whole-number daily limit from 1 to 50. Enabling delivery requires a saved destination and sharing permission.',
		vault_unavailable: 'The Telegram credential vault is temporarily unavailable.',
		delivery_unavailable: 'Telegram delivery is paused or unavailable on this installation.',
		invalid_cursor: 'This Telegram history page is unavailable. Open the newest Telegram alerts.',
		unavailable: 'Telegram delivery settings or history are temporarily unavailable.'
	},
	notices: {
		destination_saved: 'Telegram destination saved.',
		destination_removed: 'Telegram destination removed.',
		policy_saved: 'Telegram delivery settings saved.',
		advanced: 'Telegram delivery history updated.',
		idle: 'No Telegram alert was processed.'
	}
};

const telegramJa: typeof discordEn = {
	settings: 'Telegram 配信設定',
	history: 'Telegram 配信履歴',
	credential: 'Telegram Bot トークン',
	credentialHelp:
		'BotFather で Bot を作成し、Bot とのチャットを開始してから、数字のチャット ID を入力してください。配信先の情報は暗号化して保存します。',
	configured: 'Telegram の配信先を保存済み',
	unconfigured: 'Telegram の配信先は未保存',
	saveDestination: 'Telegram の配信先を保存',
	replaceDestination: 'Telegram の配信先を置き換える',
	removeDestination: 'Telegram の配信先を削除',
	pausedOnChange: '配信先を置き換えたり削除したりすると、Telegram 配信が一時停止します。',
	enable: 'Telegram 配信を有効にする',
	sharing: '選択されたシグナルの情報を Telegram に送信することを許可する',
	sharingDetails:
		'銘柄コード、市場、戦略、シグナルの方向と日時、スコア、評価、順位、対象銘柄の集計、最大3項目のスコア内訳、保存済みランキングへのリンクを Telegram に送信します。',
	dailyLimit: 'Telegram の1日あたりの配信上限',
	savePolicy: 'Telegram 配信設定を保存',
	enabled: 'Telegram 配信は有効です',
	paused: 'Telegram 配信は停止中です',
	verify: 'Telegram 設定を変更するには、パスキーで本人確認を行ってください。',
	httpsRequired: 'Telegram への実配信には、localhost 以外の HTTPS 環境が必要です。',
	advance: 'Telegram 配信を進める',
	refresh: 'Telegram 配信履歴を更新',
	newest: '最新の Telegram 通知',
	older: '過去の Telegram 通知',
	pages: 'Telegram 配信履歴のページ',
	empty: 'Telegram への配信試行はまだ記録されていません。',
	emptyPage: 'これより前の Telegram 通知はありません。',
	uncertain: '配信を確認できない',
	uncertainHelp:
		'Telegram に届いている可能性があります。配信を確認できない場合、自動再試行は停止します。',
	delivered: '配信済み',
	deliveredAt: 'Telegram 配信日時（日本時間）',
	rateLimitedUntil: 'Telegram の送信制限解除時刻（日本時間）',
	activatedAt: 'Telegram を有効にした日時（日本時間）',
	messageId: 'Telegram メッセージID',
	reasons: {
		daily_limit: 'Telegram の1日あたりの配信上限に達しました。',
		disabled: 'Telegram 配信が停止されました。',
		delivery_retry: 'Telegram 配信で一時的なエラーが発生しました。',
		delivery_failed: 'Telegram 配信に失敗しました。'
	},
	errors: {
		fresh_passkey_required: 'パスキーで本人確認してから、もう一度お試しください。',
		destination_invalid: '有効な Bot トークンと数字の Telegram チャット ID を入力してください。',
		stale_destination:
			'配信先が変更されました。このページを再読み込みし、共有設定を確認してください。',
		policy_invalid:
			'配信頻度を選択し、1日あたりの上限は1〜50の整数で入力してください。配信を有効にするには、配信先の保存と共有の許可が必要です。',
		vault_unavailable: 'Telegram の認証情報を一時的に利用できません。',
		delivery_unavailable: 'Telegram 配信は停止中か、この環境では利用できません。',
		invalid_cursor:
			'この Telegram 配信履歴は表示できません。最新の Telegram 通知を開いてください。',
		unavailable: 'Telegram の配信設定または履歴を一時的に利用できません。'
	},
	notices: {
		destination_saved: 'Telegram の配信先を保存しました。',
		destination_removed: 'Telegram の配信先を削除しました。',
		policy_saved: 'Telegram 配信設定を保存しました。',
		advanced: 'Telegram 配信履歴を更新しました。',
		idle: '処理された Telegram 通知はありません。'
	}
};

export const telegramAlertMessages = { en: telegramEn, ja: telegramJa };
export const telegramChatIdLabel = { en: 'Telegram chat ID', ja: 'Telegram チャット ID' };

const emailEn: typeof discordEn = {
	settings: 'Email delivery settings',
	history: 'Email delivery history',
	credential: 'Sender email address',
	credentialHelp:
		'Use a sender permitted by the Cloudflare binding and its single verified recipient. Trendivis encrypts both addresses before saving.',
	configured: 'Email destination saved',
	unconfigured: 'No email destination saved',
	saveDestination: 'Save email destination',
	replaceDestination: 'Replace email destination',
	removeDestination: 'Remove email destination',
	pausedOnChange: 'Replacing or removing the destination pauses email delivery.',
	enable: 'Enable email delivery',
	sharing: 'Allow sending selected signal details by email',
	sharingDetails:
		'The verified recipient receives the symbol, market, strategy, signal direction and timestamps, score, grade, rank, watchlist coverage totals, up to three score components, and a link to the saved ranking.',
	dailyLimit: 'Daily email delivery limit',
	savePolicy: 'Save email delivery settings',
	enabled: 'Email delivery enabled',
	paused: 'Email delivery paused',
	verify: 'Verify with a passkey to change email settings.',
	httpsRequired: 'Live email delivery requires an HTTPS installation outside localhost.',
	advance: 'Advance email delivery',
	refresh: 'Refresh email history',
	newest: 'Newest email alerts',
	older: 'Older email alerts',
	pages: 'Email history pages',
	empty: 'No email delivery attempts have been recorded yet.',
	emptyPage: 'No older email alerts.',
	uncertain: 'Acceptance uncertain',
	uncertainHelp:
		'Cloudflare may have accepted this email. Automatic retries stop when acceptance cannot be confirmed.',
	delivered: 'Accepted by Cloudflare',
	deliveredAt: 'Cloudflare acceptance (JST)',
	rateLimitedUntil: 'Email rate limit until (JST)',
	activatedAt: 'Email delivery enabled at (JST)',
	messageId: 'Message fingerprint',
	reasons: {
		daily_limit: 'The daily email delivery limit was reached.',
		disabled: 'Email delivery was paused.',
		delivery_retry: 'Email delivery encountered a temporary failure.',
		delivery_failed: 'Email delivery failed.'
	},
	errors: {
		fresh_passkey_required: 'Verify with your passkey and try again.',
		stale_destination: 'The destination changed. Review and save the delivery settings again.',
		destination_invalid: 'Enter valid sender and recipient email addresses.',
		policy_invalid:
			'Choose a delivery cadence and use a whole-number daily limit from 1 to 50. Enabling delivery requires a saved destination and sharing permission.',
		vault_unavailable: 'The email credential vault is temporarily unavailable.',
		delivery_unavailable: 'Email delivery is paused or unavailable on this installation.',
		invalid_cursor: 'This email history page is unavailable. Open the newest email alerts.',
		unavailable: 'Email delivery settings or history are temporarily unavailable.'
	},
	notices: {
		destination_saved: 'Email destination saved.',
		destination_removed: 'Email destination removed.',
		policy_saved: 'Email delivery settings saved.',
		advanced: 'Email delivery history updated.',
		idle: 'No email alert was processed.'
	}
};

const emailJa: typeof discordEn = {
	settings: 'メール配信設定',
	history: 'メール配信履歴',
	credential: '送信元メールアドレス',
	credentialHelp:
		'Cloudflare バインディングで許可された送信元と、確認済みの単一の宛先を指定してください。両方のアドレスは暗号化して保存します。',
	configured: 'メールの配信先を保存済み',
	unconfigured: 'メールの配信先は未保存',
	saveDestination: 'メールの配信先を保存',
	replaceDestination: 'メールの配信先を置き換える',
	removeDestination: 'メールの配信先を削除',
	pausedOnChange: '配信先を置き換えたり削除したりすると、メール配信が一時停止します。',
	enable: 'メール配信を有効にする',
	sharing: '選択されたシグナルの情報をメールで送信することを許可する',
	sharingDetails:
		'確認済みの宛先に、銘柄コード、市場、戦略、シグナルの方向と日時、スコア、評価、順位、対象銘柄の集計、最大3項目のスコア内訳、保存済みランキングへのリンクを送信します。',
	dailyLimit: 'メールの1日あたりの配信上限',
	savePolicy: 'メール配信設定を保存',
	enabled: 'メール配信は有効です',
	paused: 'メール配信は停止中です',
	verify: 'メール設定を変更するには、パスキーで本人確認を行ってください。',
	httpsRequired: 'メールの実配信には、localhost 以外の HTTPS 環境が必要です。',
	advance: 'メール配信を進める',
	refresh: 'メール配信履歴を更新',
	newest: '最新のメール通知',
	older: '過去のメール通知',
	pages: 'メール配信履歴のページ',
	empty: 'メールの配信試行はまだ記録されていません。',
	emptyPage: 'これより前のメール通知はありません。',
	uncertain: '受け付けを確認できない',
	uncertainHelp:
		'Cloudflare がメールを受け付けている可能性があります。確認できない場合、自動再試行は停止します。',
	delivered: 'Cloudflare が受け付け済み',
	deliveredAt: 'Cloudflare 受付日時（日本時間）',
	rateLimitedUntil: 'メールの送信制限解除時刻（日本時間）',
	activatedAt: 'メール配信を有効にした日時（日本時間）',
	messageId: 'メッセージのフィンガープリント',
	reasons: {
		daily_limit: 'メールの1日あたりの配信上限に達しました。',
		disabled: 'メール配信が停止されました。',
		delivery_retry: 'メール配信で一時的なエラーが発生しました。',
		delivery_failed: 'メール配信に失敗しました。'
	},
	errors: {
		fresh_passkey_required: 'パスキーで本人確認してから、もう一度お試しください。',
		stale_destination: '配信先が変更されました。メール配信設定を見直し、もう一度保存してください。',
		destination_invalid: '有効な送信元と宛先のメールアドレスを入力してください。',
		policy_invalid:
			'配信頻度を選択し、1日あたりの上限は1〜50の整数で入力してください。配信を有効にするには、配信先の保存と共有の許可が必要です。',
		vault_unavailable: 'メールの認証情報を一時的に利用できません。',
		delivery_unavailable: 'メール配信は停止中か、この環境では利用できません。',
		invalid_cursor: 'このメール配信履歴は表示できません。最新のメール通知を開いてください。',
		unavailable: 'メールの配信設定または履歴を一時的に利用できません。'
	},
	notices: {
		destination_saved: 'メールの配信先を保存しました。',
		destination_removed: 'メールの配信先を削除しました。',
		policy_saved: 'メール配信設定を保存しました。',
		advanced: 'メール配信履歴を更新しました。',
		idle: '処理されたメール通知はありません。'
	}
};

export const emailAlertMessages = { en: emailEn, ja: emailJa };
export const emailAlertDetails = {
	en: {
		recipient: 'Recipient email address',
		bindingRequired: 'Email delivery requires the Cloudflare WATCHLIST_EMAIL binding.',
		acceptanceHelp: 'The history records Cloudflare acceptance. Inbox delivery is unverified.'
	},
	ja: {
		recipient: '宛先メールアドレス',
		bindingRequired: 'メール配信には Cloudflare の WATCHLIST_EMAIL バインディングが必要です。',
		acceptanceHelp: '履歴には Cloudflare の受け付けを記録します。受信箱への到着は未確認です。'
	}
};

const webhookEn: typeof discordEn = {
	settings: 'Webhook delivery settings',
	history: 'Webhook delivery history',
	credential: 'Webhook target',
	credentialHelp:
		'Enter the target name configured by your operator and its 32-byte signing key in unpadded base64url. Trendivis encrypts both values before saving.',
	configured: 'Webhook destination saved',
	unconfigured: 'No webhook destination saved',
	saveDestination: 'Save webhook destination',
	replaceDestination: 'Replace webhook destination',
	removeDestination: 'Remove webhook destination',
	pausedOnChange: 'Replacing or removing the destination pauses webhook delivery.',
	enable: 'Enable webhook delivery',
	sharing: 'Allow sending selected signal details to the webhook receiver',
	sharingDetails:
		'The configured receiver gets the symbol, market, strategy, signal direction and timestamps, score, grade, rank, watchlist coverage totals, up to three score components, and a link to the saved ranking.',
	dailyLimit: 'Daily webhook delivery limit',
	savePolicy: 'Save webhook delivery settings',
	enabled: 'Webhook delivery enabled',
	paused: 'Webhook delivery paused',
	verify: 'Verify with a passkey to change webhook settings.',
	httpsRequired: 'Live webhook delivery requires an HTTPS installation outside localhost.',
	advance: 'Advance webhook delivery',
	refresh: 'Refresh webhook history',
	newest: 'Newest webhook alerts',
	older: 'Older webhook alerts',
	pages: 'Webhook history pages',
	empty: 'No webhook delivery attempts have been recorded yet.',
	emptyPage: 'No older webhook alerts.',
	uncertain: 'Acceptance uncertain',
	uncertainHelp:
		'The receiver may have accepted this alert. Automatic retries stop when acceptance cannot be confirmed.',
	delivered: 'Accepted by receiver',
	deliveredAt: 'Webhook acceptance (JST)',
	rateLimitedUntil: 'Webhook rate limit until (JST)',
	activatedAt: 'Webhook delivery enabled at (JST)',
	messageId: 'Private receipt',
	reasons: {
		daily_limit: 'The daily webhook delivery limit was reached.',
		disabled: 'Webhook delivery was paused.',
		delivery_retry: 'Webhook delivery encountered a temporary failure.',
		delivery_failed: 'Webhook delivery failed.'
	},
	errors: {
		fresh_passkey_required: 'Verify with your passkey and try again.',
		stale_destination: 'The destination changed. Reload this page and review the sharing settings.',
		destination_invalid: 'Enter the configured webhook target and a valid 32-byte signing key.',
		policy_invalid:
			'Choose a delivery cadence and use a whole-number daily limit from 1 to 50. Enabling delivery requires a saved destination and sharing permission.',
		vault_unavailable: 'The webhook credential vault is temporarily unavailable.',
		delivery_unavailable: 'Webhook delivery is paused or unavailable on this installation.',
		invalid_cursor: 'This webhook history page is unavailable. Open the newest webhook alerts.',
		unavailable: 'Webhook delivery settings or history are temporarily unavailable.'
	},
	notices: {
		destination_saved: 'Webhook destination saved.',
		destination_removed: 'Webhook destination removed.',
		policy_saved: 'Webhook delivery settings saved.',
		advanced: 'Webhook delivery history updated.',
		idle: 'No webhook alert was processed.'
	}
};

const webhookJa: typeof discordEn = {
	settings: 'Webhook 配信設定',
	history: 'Webhook 配信履歴',
	credential: 'Webhook の対象名',
	credentialHelp:
		'運用者が指定した対象名と、パディングなしの base64url 形式で32バイトの署名鍵を入力してください。両方の値は暗号化して保存します。',
	configured: 'Webhook の配信先を保存済み',
	unconfigured: 'Webhook の配信先は未保存',
	saveDestination: 'Webhook の配信先を保存',
	replaceDestination: 'Webhook の配信先を置き換える',
	removeDestination: 'Webhook の配信先を削除',
	pausedOnChange: '配信先を置き換えたり削除したりすると、Webhook 配信が一時停止します。',
	enable: 'Webhook 配信を有効にする',
	sharing: '選択されたシグナルの情報を Webhook の受信側に送信することを許可する',
	sharingDetails:
		'設定済みの受信側に、銘柄コード、市場、戦略、シグナルの方向と日時、スコア、評価、順位、対象銘柄の集計、最大3項目のスコア内訳、保存済みランキングへのリンクを送信します。',
	dailyLimit: 'Webhook の1日あたりの配信上限',
	savePolicy: 'Webhook 配信設定を保存',
	enabled: 'Webhook 配信は有効です',
	paused: 'Webhook 配信は停止中です',
	verify: 'Webhook 設定を変更するには、パスキーで本人確認を行ってください。',
	httpsRequired: 'Webhook への実配信には、localhost 以外の HTTPS 環境が必要です。',
	advance: 'Webhook 配信を進める',
	refresh: 'Webhook 配信履歴を更新',
	newest: '最新の Webhook 通知',
	older: '過去の Webhook 通知',
	pages: 'Webhook 配信履歴のページ',
	empty: 'Webhook への配信試行はまだ記録されていません。',
	emptyPage: 'これより前の Webhook 通知はありません。',
	uncertain: '受け付けを確認できない',
	uncertainHelp:
		'受信側が通知を受け付けている可能性があります。確認できない場合、自動再試行は停止します。',
	delivered: '受信側が受け付け済み',
	deliveredAt: 'Webhook 受付日時（日本時間）',
	rateLimitedUntil: 'Webhook の送信制限解除時刻（日本時間）',
	activatedAt: 'Webhook 配信を有効にした日時（日本時間）',
	messageId: '非公開の受領記録',
	reasons: {
		daily_limit: 'Webhook の1日あたりの配信上限に達しました。',
		disabled: 'Webhook 配信が停止されました。',
		delivery_retry: 'Webhook 配信で一時的なエラーが発生しました。',
		delivery_failed: 'Webhook 配信に失敗しました。'
	},
	errors: {
		fresh_passkey_required: 'パスキーで本人確認してから、もう一度お試しください。',
		stale_destination:
			'配信先が変更されました。このページを再読み込みして共有設定を見直してください。',
		destination_invalid: '設定済みの Webhook の対象名と有効な32バイトの署名鍵を入力してください。',
		policy_invalid:
			'配信頻度を選択し、1日あたりの上限は1〜50の整数で入力してください。配信を有効にするには、配信先の保存と共有の許可が必要です。',
		vault_unavailable: 'Webhook の認証情報を一時的に利用できません。',
		delivery_unavailable: 'Webhook 配信は停止中か、この環境では利用できません。',
		invalid_cursor: 'この Webhook 配信履歴は表示できません。最新の Webhook 通知を開いてください。',
		unavailable: 'Webhook の配信設定または履歴を一時的に利用できません。'
	},
	notices: {
		destination_saved: 'Webhook の配信先を保存しました。',
		destination_removed: 'Webhook の配信先を削除しました。',
		policy_saved: 'Webhook 配信設定を保存しました。',
		advanced: 'Webhook 配信履歴を更新しました。',
		idle: '処理された Webhook 通知はありません。'
	}
};

export const webhookAlertMessages = { en: webhookEn, ja: webhookJa };
export const webhookAlertDetails = {
	en: {
		secret: 'Webhook signing key',
		bindingRequired:
			'Webhook delivery requires the Cloudflare WATCHLIST_WEBHOOK_RECEIVER binding and a configured target.',
		operatorTarget: 'Operator-configured target',
		targetChanged:
			'The saved destination differs from the operator target. Replace it to deliver alerts.',
		acceptanceHelp: 'A private receipt records that the configured receiver accepted the alert.'
	},
	ja: {
		secret: 'Webhook の署名鍵',
		bindingRequired:
			'Webhook 配信には Cloudflare の WATCHLIST_WEBHOOK_RECEIVER バインディングと対象名の設定が必要です。',
		operatorTarget: '運用者が指定した対象名',
		targetChanged:
			'保存済みの配信先が運用者の指定と異なります。通知を配信するには、配信先を置き換えてください。',
		acceptanceHelp: '非公開の受領記録は、設定済みの受信側が通知を受け付けたことを示します。'
	}
};

const digestEn = {
	cadence: 'Delivery cadence',
	immediate: 'Immediate',
	daily: 'Daily digest',
	schedule: 'Daily digests are sent between 21:00 and 22:00 JST.',
	history: 'Daily digest history',
	table: 'Digest batches',
	channel: 'Digest channel',
	channels: {
		mock: 'Mock',
		discord: 'Discord',
		telegram: 'Telegram',
		email: 'Email',
		webhook: 'Webhook'
	},
	show: 'Show digests',
	pages: 'Daily digest history pages',
	newest: 'Newest digests',
	older: 'Older digests',
	empty: 'No daily digests have been recorded for this channel.',
	emptyPage: 'No older daily digests.',
	day: 'Delivery date (JST)',
	id: (id: string) => `Digest #${id}`,
	grouped: (id: string) => `Included in digest #${id}`,
	members: 'Signals',
	acceptedAt: 'Accepted at (JST)',
	mockDeliveredAt: 'Mock delivery (JST)',
	receipt: 'Receipt reference',
	status: {
		pending: 'Ready',
		retrying: 'Retrying',
		leased: 'Processing',
		failed: 'Failed',
		uncertain: 'Acceptance uncertain',
		suppressed: 'Suppressed',
		expired: 'Expired',
		canceled: 'Canceled'
	},
	delivered: {
		mock: 'Mock delivered',
		discord: 'Accepted by Discord',
		telegram: 'Accepted by Telegram',
		email: 'Accepted by Cloudflare',
		webhook: 'Accepted by receiver'
	},
	reasons: {
		disabled: 'Delivery was paused before the digest could be sent.',
		delivery_retry: 'Delivery encountered a temporary failure.',
		delivery_failed: 'Delivery failed.',
		delivery_uncertain: 'Acceptance could not be confirmed.',
		lease_expired: 'The processing attempt expired.',
		stale: 'The delivery window ended.'
	},
	unknownStatus: 'Status unavailable',
	unknownReason: 'Reason unavailable',
	errors: {
		invalid_cursor: 'This digest history page is unavailable. Open the newest digests.',
		unavailable: 'Daily digest history is temporarily unavailable.'
	}
};

const digestJa: typeof digestEn = {
	cadence: '配信頻度',
	immediate: '即時配信',
	daily: '日次ダイジェスト',
	schedule: '日次ダイジェストは日本時間の21時から22時までに配信します。',
	history: '日次ダイジェスト履歴',
	table: 'ダイジェスト一覧',
	channel: 'ダイジェストの通知先',
	channels: {
		mock: '模擬配信',
		discord: 'Discord',
		telegram: 'Telegram',
		email: 'メール',
		webhook: 'Webhook'
	},
	show: 'ダイジェストを表示',
	pages: '日次ダイジェスト履歴のページ',
	newest: '最新のダイジェスト',
	older: '過去のダイジェスト',
	empty: 'この通知先の日次ダイジェストはまだ記録されていません。',
	emptyPage: 'これより前のダイジェストはありません。',
	day: '配信日（日本時間）',
	id: (id: string) => `ダイジェスト #${id}`,
	grouped: (id: string) => `ダイジェスト #${id} に収録`,
	members: 'シグナル数',
	acceptedAt: '受付日時（日本時間）',
	mockDeliveredAt: '模擬配信日時（日本時間）',
	receipt: '受領記録',
	status: {
		pending: '配信待ち',
		retrying: '再試行待ち',
		leased: '処理中',
		failed: '配信失敗',
		uncertain: '受け付けを確認できない',
		suppressed: '配信見送り',
		expired: '期限切れ',
		canceled: 'キャンセル済み'
	},
	delivered: {
		mock: '模擬配信済み',
		discord: 'Discord が受け付け済み',
		telegram: 'Telegram が受け付け済み',
		email: 'Cloudflare が受け付け済み',
		webhook: '受信側が受け付け済み'
	},
	reasons: {
		disabled: 'ダイジェストを送信する前に配信が停止されました。',
		delivery_retry: '配信で一時的なエラーが発生しました。',
		delivery_failed: '配信に失敗しました。',
		delivery_uncertain: '受け付けを確認できませんでした。',
		lease_expired: '処理の制限時間を超えました。',
		stale: '配信時間が終了しました。'
	},
	unknownStatus: '状態を確認できません',
	unknownReason: '理由を確認できません',
	errors: {
		invalid_cursor: 'この履歴は表示できません。最新のダイジェストを開いてください。',
		unavailable: '日次ダイジェスト履歴を一時的に利用できません。'
	}
};

export const digestAlertMessages = { en: digestEn, ja: digestJa };
