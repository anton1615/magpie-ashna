#!/usr/bin/env bash
# Keeps the ashna sign-in alive: every /api/auth/session slides the 90-day
# window and hands back a new ashna-web cookie. magpie never calls a plugin's
# auth.refresh for cookie sign-ins, so this runs on a timer instead.
set -u
CFG="${MAGPIE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/magpie}"
LOG="${ASHNA_RENEW_LOG:-${TMPDIR:-/tmp}/ashna-renew.log}"
PLUGIN_PATH="${ASHNA_PLUGIN_PATH:-$(cd "$(dirname "$0")/.." && pwd)}"
MAGPIE_BIN="${MAGPIE_BIN:-magpie}"
XDG_CONFIG_HOME="$(dirname "$CFG")"
KEY=$(python3 - "$CFG/plugin-auth.json" <<'EOF'
import json, sys
try:
    print(json.load(open(sys.argv[1]))["ashna"]["key"].split("ashna-web=")[-1].split(";")[0])
except Exception:
    print("")
EOF
)
if [ -z "$KEY" ]; then echo "$(date -Is) no ashna sign-in to renew" >>"$LOG"; exit 0; fi
NEW=$(KEY="$KEY" python3 - <<'EOF'
import os, sys, urllib.request
key = os.environ["KEY"]
req = urllib.request.Request(
    "https://app.ashna.ai/api/auth/session",
    headers={"cookie": "ashna-web=" + key, "accept": "application/json"},
)
try:
    r = urllib.request.urlopen(req, timeout=25)
except Exception as e:
    print("", file=sys.stderr); sys.exit(1)
for c in r.headers.get_all("set-cookie") or []:
    if c.startswith("ashna-web="):
        print(c.split(";")[0].split("=", 1)[1]); break
EOF
)
if [ -z "$NEW" ] || [ "$NEW" = "$KEY" ]; then echo "$(date -Is) unchanged" >>"$LOG"; exit 0; fi
python3 - "$CFG/plugin-auth.json" "$NEW" <<'EOF'
import json, os, sys
p, key = sys.argv[1], sys.argv[2]
d = json.load(open(p))
d["ashna"]["key"] = key
json.dump(d, open(p, "w")); os.chmod(p, 0o600)
EOF
# a running plugin host keeps the old key in memory
XDG_CONFIG_HOME="$(dirname "$CFG")" XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}" \
  "$MAGPIE_BIN" plugin add "$PLUGIN_PATH" >/dev/null 2>&1
echo "$(date -Is) renewed (${#NEW} bytes)" >>"$LOG"
