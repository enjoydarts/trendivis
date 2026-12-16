#!/bin/zsh -f
# Run in an interactive macOS Terminal. Only gh prompts for and reads values.
set -eu
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
repo=enjoydarts/trendivis
target=production
if [[ ! -t 0 || ! -t 1 ]]; then
  print -u2 'Mac のターミナルで直接実行してください。'
  exit 1
fi

print "GitHub Actions   $repo   環境 $target"
print '値は GitHub CLI の非表示入力欄に貼り付け、各項目で Return を押してください。'
print '以下の4件を用意してください。設定が一部だけの場合、次の本番デプロイは停止します。'
print '  1. Resend の送信専用 API キー'
print '  2. Cloudflare の専用トークン（対象アカウントの Account Analytics Read）'
print '  3. Resend で認証済みの送信元メールアドレス（表示名なし）'
print '  4. 受信先メールアドレス1件'
print 'Ctrl+C で中断できます。再実行時は登録済みの名前をスキップします。'

names=(RESEND_API_KEY D1_ANALYTICS_TOKEN D1_ALERT_FROM D1_ALERT_TO)
registered=$(gh secret list --repo "$repo" --env "$target" --json name --jq '.[].name')
for name in "${names[@]}"; do
  if grep -Fxq "$name" <<< "$registered"; then
    print "$name は登録済みです。"
    continue
  fi
  print
  print "入力する項目  $name"
  gh secret set "$name" --repo "$repo" --env "$target"
done
registered=$(gh secret list --repo "$repo" --env "$target" --json name --jq '.[].name')
for name in "${names[@]}"; do
  if ! grep -Fxq "$name" <<< "$registered"; then
    print -u2 "未登録の項目  $name"
    exit 1
  fi
done
print '4件の登録を確認しました。デプロイやメール送信は行っていません。'
