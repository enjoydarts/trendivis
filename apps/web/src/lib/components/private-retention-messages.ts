export type PrivateRetentionFormError =
	| 'private_retention_confirmation'
	| 'fresh_passkey_required'
	| 'private_retention_changed'
	| 'unavailable';

const en = {
	title: 'Run retention',
	run: 'Run ID',
	originalStatus: 'Original status',
	session: 'Trading date',
	market: 'Market',
	attempts: 'Attempts',
	finished: 'Run finished',
	preview:
		'Deleting this run removes its unpublished job record and prevents the same run ID from being queued again.',
	covered: 'Cleanup covers tracked artifacts stored exclusively for this run.',
	legacy:
		'This run predates artifact tracking. Deletion removes its job record and retains its stored artifacts.',
	retained:
		'Published results, shared inputs and partitions, provider data, and research or outcome evidence are retained.',
	confirmHint: 'Enter this exact text to confirm deletion.',
	confirmation: 'Deletion confirmation',
	purge: 'Permanently delete run',
	advance: 'Continue cleanup',
	verifyHint: 'Verify with a passkey before deleting or continuing cleanup.',
	requestedAt: 'Deletion requested',
	completedAt: 'Cleanup recorded',
	cleaned: 'Run-owned objects removed',
	guards: 'Write guards retained',
	guardsHint: 'Empty guards prevent a previously admitted upload from restoring deleted bytes.',
	resumeHint: 'Continue cleanup processes the next group of tracked objects.',
	lastError: 'The last cleanup step could not finish. Continue cleanup to retry it.',
	reasons: {
		not_terminal: 'Deletion is available for failed and partially completed private runs.',
		published: 'Completed or previously published runs are protected.',
		protected: 'Saved evidence references this run and protects it from deletion.'
	},
	status: {
		pending: 'Run metadata deleted. Cleanup is pending.',
		complete: 'Run cleanup complete.',
		metadata_only: 'Run metadata deleted. Older artifacts were retained.'
	},
	errors: {
		private_retention_confirmation: 'Enter the exact deletion confirmation shown below.',
		fresh_passkey_required: 'Verify with your passkey and try again.',
		private_retention_changed:
			'The run or its deletion preview changed. Review the updated details.',
		unavailable: 'Run retention is temporarily unavailable.'
	}
};

const ja: typeof en = {
	title: '実行データの保持',
	run: '実行 ID',
	originalStatus: '削除前の状態',
	session: '取引日',
	market: '市場',
	attempts: '試行回数',
	finished: '実行の終了日時',
	preview:
		'この実行を削除すると、未公開のジョブ記録が消去され、同じ実行 ID を再登録できなくなります。',
	covered: 'この実行専用として記録された保存データをクリーンアップします。',
	legacy:
		'この実行は保存データの追跡を開始する前のものです。ジョブ記録を削除し、保存データは保持します。',
	retained:
		'公開済みの結果、共有の入力やパーティション、データ提供元のデータ、リサーチや結果評価の証跡は保持します。',
	confirmHint: '削除を確定するには、次の文字列をそのまま入力してください。',
	confirmation: '削除の確認',
	purge: '実行を完全に削除',
	advance: 'クリーンアップを続ける',
	verifyHint: '削除やクリーンアップの続行には、パスキーで本人確認してください。',
	requestedAt: '削除の受付日時',
	completedAt: 'クリーンアップの記録日時',
	cleaned: '削除した実行専用オブジェクト',
	guards: '保持した書き込み防止用オブジェクト',
	guardsHint:
		'空のオブジェクトを残し、すでに許可されたアップロードによって削除データが復元されるのを防ぎます。',
	resumeHint: 'クリーンアップを続けると、記録された次のオブジェクト群を処理します。',
	lastError: '前回のクリーンアップは完了しませんでした。続行すると再試行します。',
	reasons: {
		not_terminal: '失敗または一部完了した非公開の実行を削除できます。',
		published: '完了した実行と公開済みの実行は保護されています。',
		protected: '保存済みの証跡がこの実行を参照しているため、削除できません。'
	},
	status: {
		pending: '実行メタデータを削除しました。クリーンアップを待機中です。',
		complete: '実行のクリーンアップが完了しました。',
		metadata_only: '実行メタデータを削除しました。旧形式の保存データは保持しました。'
	},
	errors: {
		private_retention_confirmation: '下に表示された削除確認の文字列を正確に入力してください。',
		fresh_passkey_required: 'パスキーで本人確認してから、もう一度お試しください。',
		private_retention_changed:
			'実行または削除の確認内容が変わりました。最新の内容を確認してください。',
		unavailable: '実行データの保持機能を一時的に利用できません。'
	}
};

export const privateRetentionMessages = { en, ja };
