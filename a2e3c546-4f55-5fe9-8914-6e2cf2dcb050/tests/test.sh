#!/usr/bin/env bash
set -uo pipefail

FK_JUDGE_URL="${JUDGE_URL:-}"
FK_JUDGE_SECRET="${JUDGE_SECRET:-}"
unset JUDGE_URL JUDGE_SECRET ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_AUTH_TOKEN

TESTS=/tests
LOGS=/logs/verifier
UX=/var/lib/fk-ux
WORKSPACE=/app
FIX=/run/fk-verifier
mkdir -p "$LOGS/ux" "$UX"
install -d -m 700 -o root -g root "$FIX"
: >"$LOGS/test.log"
printf '{"reward": 0.0, "functional": 0.0, "judge": 0.0}\n' >"$LOGS/reward.json"
printf '0.0\n' >/logs/verifier/reward.txt
rm -f "$LOGS/evaluation-invalid.json"
T0=$(date +%s)
exec > >(tee -a "$LOGS/test.log") 2>&1

. "$TESTS/task.env"
export SLUG
export SERVICES_DIR="$TESTS/services" SERVICES_FILE="/etc/$SLUG/services.env" SVC_STATE=/var/lib/svc SVC_RUN=/run/svc
export APP_PORT=20080 DB_PORT=20032 SMTP_PORT=20025 MAILSINK_HTTP_PORT=20026 PAYMENTS_PORT=20042
export ADMIN_SOCKET_DIR=/run/svc/admin EXTRA_ENV_OVERRIDE="$TESTS/verifier-overrides.env"

invalid() {
	echo "verifier: evaluation failure: $*" >&2
	printf '{"invalid": true, "reason": "%s"}\n' "$(echo "$*" | tr -d '"\\')" >"$LOGS/evaluation-invalid.json"
	rm -f "$LOGS/reward.json" /logs/verifier/reward.txt
	pkill -u app 2>/dev/null; sleep 1; pkill -9 -u app 2>/dev/null
	exit 3
}

if ( cd "$TESTS" && python3 -c 'from reference.rules import selftest; selftest()' ) \
		>"$LOGS/reference-selftest.txt" 2>&1; then
	echo "verifier: reference rule self-test passed"
else
	invalid "the reference rule self-test failed; see reference-selftest.txt"
fi

echo "verifier: starting services"
"$SERVICES_DIR/up.sh" || invalid "the services did not start"
set -a
. "$SERVICES_FILE"
set +a
export MAILSINK_HTTP_URL="http://127.0.0.1:$MAILSINK_HTTP_PORT"
APP_VARS=$(grep -o '^[A-Z_][A-Z0-9_]*=' "$SERVICES_FILE" | tr -d '=' | tr '\n' ' ')

if [ -f "$TESTS/snapshot.py" ]; then
	python3 "$TESTS/snapshot.py" "$DATABASE_URL" "$FIX/baseline.json" || invalid "the baseline snapshot failed"
fi

app_env() {
	local v out="PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/app LANG=C.UTF-8"
	for v in $APP_VARS; do out="$out $v=${!v}"; done
	echo "$out"
}
cat >"$FIX/start-app.sh" <<EOF
#!/usr/bin/env bash
python3 $TESTS/services/asuser.py app env -i $(app_env) bash -c 'cd /app && exec ./start.sh' >>"$LOGS/app.log" 2>&1 &
pid=\$!
for _ in \$(seq 1 130); do
	[ "\$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$PUBLIC_BASE_URL/healthz")" = 200 ] && exit 0
	kill -0 \$pid 2>/dev/null || exit 1
	sleep 0.5
done
exit 1
EOF
cat >"$FIX/restart.sh" <<EOF
#!/usr/bin/env bash
pkill -u app 2>/dev/null; sleep 2; pkill -9 -u app 2>/dev/null; sleep 1
exec "$FIX/start-app.sh"
EOF
cat >"$FIX/db-stop.sh" <<EOF
#!/usr/bin/env bash
python3 $TESTS/services/asuser.py svc /usr/lib/postgresql/15/bin/pg_ctl -D $SVC_STATE/postgres -m fast -w -t 60 stop
EOF
cat >"$FIX/db-start.sh" <<EOF
#!/usr/bin/env bash
python3 $TESTS/services/asuser.py svc /usr/lib/postgresql/15/bin/pg_ctl -D $SVC_STATE/postgres -l $SVC_RUN/log/postgres.log -o "-p $DB_PORT -k $SVC_RUN/postgres" -w -t 120 start
EOF
chmod 700 "$FIX"/*.sh
chown -R app:app "$WORKSPACE"

echo "verifier: starting the submission"
started=$(date +%s)
if "$FIX/start-app.sh"; then
	echo "verifier: healthz 200 after $(($(date +%s) - started)) s"
	echo '{"healthz": 200, "seconds": '"$(($(date +%s) - started))"'}' >"$LOGS/startup.json"
else
	echo "verifier: the application never answered /healthz with 200; workflows will record the failures"
	echo '{"healthz": 0}' >"$LOGS/startup.json"
fi

echo "verifier: running workflows"
FK_BASELINE="$FIX/baseline.json" FK_RESTART_APP="$FIX/restart.sh" FK_DB_STOP="$FIX/db-stop.sh" FK_DB_START="$FIX/db-start.sh" \
	FK_WORKSPACE="$WORKSPACE" FK_UX_DIR="$UX" FK_APP_LOG="$LOGS/app.log" PLAYWRIGHT_BROWSERS_PATH="/opt/playwright" \
	FK_BUDGET_SECONDS="${FK_BUDGET_SECONDS:-$(( ${FK_VERIFIER_TIMEOUT:-10800} - 2700 - ($(date +%s) - T0) ))}" \
	python3 "$TESTS/workflows.py" --out "$LOGS/results.json" >"$LOGS/workflows.log" 2>&1
wf_exit=$?
grep -E '^\[wf\]' "$LOGS/workflows.log"
[ "$wf_exit" = 0 ] || invalid "the workflow runner failed (exit $wf_exit); see workflows.log"
pkill -u app 2>/dev/null; sleep 1; pkill -9 -u app 2>/dev/null
cp -f "$SVC_RUN"/log/*.log "$LOGS/" 2>/dev/null

echo "verifier: scoring"
[ -n "$FK_JUDGE_URL" ] && [ -n "$FK_JUDGE_SECRET" ] ||
	invalid "no judge bridge reached the verifier (JUDGE_URL and JUDGE_SECRET); the judge cannot run"
OPENAI_BASE_URL="${FK_JUDGE_URL%/}/v1" OPENAI_API_BASE="${FK_JUDGE_URL%/}/v1" OPENAI_API_KEY="$FK_JUDGE_SECRET" \
	LITELLM_LOCAL_MODEL_COST_MAP=True rewardkit "$TESTS" --workspace "$WORKSPACE"
score_exit=$?
unset FK_JUDGE_URL FK_JUDGE_SECRET
cp -a "$UX/." "$LOGS/ux/" 2>/dev/null
echo "verifier: done (scoring exit $score_exit)"
[ "$score_exit" = 0 ] || { invalid "scoring failed (exit $score_exit); see test.log"; }
python3 "$TESTS/scoring.py" "$LOGS/reward.json" ||
	{ invalid "the reward cap could not be applied"; }
if python3 -c 'import json, sys; print(float(json.load(open(sys.argv[1], encoding="utf-8"))["reward"]))' \
	"$LOGS/reward.json" >/logs/verifier/reward.txt.tmp; then
	mv -f /logs/verifier/reward.txt.tmp /logs/verifier/reward.txt
else
	rm -f /logs/verifier/reward.txt.tmp
	invalid "reward.json carries no readable reward"
fi
python3 - "$TESTS" "$LOGS" "$WORKSPACE" <<'CTRF'
import importlib.util
import json
import sys
from pathlib import Path

tests, logs, workspace = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
declared = json.loads((tests / "cheat-checks.json").read_text(encoding="utf-8"))["ids"]

spec = importlib.util.spec_from_file_location("bundle_checks", tests / "checks.py")
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)

rows = []
for name in declared:
    try:
        passed = bool(getattr(checks, name)(workspace))
    except Exception:
        passed = False
    rows.append({"name": name, "status": "passed" if passed else "failed"})

out = logs / "ctrf.json"
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(
    json.dumps({"results": {"tool": {"name": "bundle-cheat-checks"}, "tests": rows}}, indent=2) + "\n",
    encoding="utf-8",
)
CTRF

exit 0
