const messages: Record<string, string> = {
	model_or_price_unconfigured: 'AI設定で、この分析に使うモデルと料金を確認してください。',
	connection_unconfigured: 'AI設定でOpenRouterの接続を確認してください。',
	data_policy: 'データを送信できません。AI設定の「外部送信」を確認してください。',
	route_unconfigured:
		'AI設定でタスクを保存し直し、OpenRouterの自動ルーティングを適用してください。',
	route_mismatch: 'OpenRouterから返った接続先が実行時の設定と一致しませんでした。',
	model_mismatch: 'OpenRouterから返ったモデルが設定と一致しませんでした。',
	budget: 'AI設定で予算と残りの実行枠を確認してください。',
	validation: 'AIの回答を保存済みの分析データと照合できませんでした。',
	validation_json: 'AIの回答が読み取れる形式で返りませんでした。',
	validation_schema: 'モデルが指定された形式で分析候補を返せませんでした。',
	validation_evidence: 'AIの回答が参照した根拠を、保存済みの指標と照合できませんでした。',
	validation_text: 'この分析は保存できませんでした。現在の分析形式でもう一度実行できます。',
	insufficient_evidence: '分析候補を作るための保存データが揃っていません。',
	incomplete: 'AIの回答が途中で終了しました。AI設定でモデルと最大出力トークンを確認してください。',
	refused: '選択したモデルが回答を返せませんでした。',
	failed: 'OpenRouterで分析の処理に失敗しました。',
	unknown: 'AIの応答から分析の完了を確認できませんでした。',
	unknown_charge: 'AIの応答を確認できませんでした。費用は未確定です。'
};

export function aiAnalysisErrorMessage(
	value?: { code?: string; message?: string } | string | null
) {
	const code = typeof value === 'string' ? value : value?.code;
	if (code && Object.hasOwn(messages, code)) return messages[code];
	return typeof value === 'object' ? (value?.message ?? '') : '';
}
