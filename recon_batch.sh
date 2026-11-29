#!/bin/bash
set -e

echo "======== PHASE 1: SPA + JS Bundle Recon ========"
echo "=== 1. Main NG page headers ==="
curl -sI "https://www.sportybet.com/ng/" 2>/dev/null || echo "BLOCKED/LIVE"

echo -e "\n=== 2. SPA index HTML script extraction ==="
curl -s "https://www.sportybet.com/ng/" 2>/dev/null | grep -oP '(?<=src=")[^"]+\.js' | head -10 || true

echo -e "\n=== 3. API probe: share code resolution ==="
curl -s -o /dev/null -w "%{http_code}" "https://www.sportybet.com/api/ng/orders/share/TESTCODE" || true

echo -e "\n=== Recon Complete ==="
EOF
chmod +x /workspaces/projects/sportybet-bot/recon_batch.sh
/workspaces/projects/sportybet-bot/recon_batch.sh
