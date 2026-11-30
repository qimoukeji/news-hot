#!/usr/bin/env bash
set -euo pipefail
umask 077
command=${1:?prepare or apply}
sha=${2:?Full commit SHA}
approval=${3:-}
history_approval=${4:-}
[[ $sha =~ ^[a-f0-9]{40}$ ]] || { echo 'Invalid commit SHA' >&2; exit 2; }
[[ $command == prepare || $command == apply ]] || exit 2
root=${NEWSHOT_ROOT:-/opt/news-hot}
tool=$(cd "$(dirname "$0")" && pwd)/manifest.cjs
bundle=$root/incoming/$sha
release=$root/releases/$sha
[[ -f $root/shared/.env && -f $root/shared/initialized && -f $root/shared/db-image-id ]] || {
  echo 'Approved bootstrap and data import must finish before automatic deployment' >&2; exit 1;
}
exec 9>"$root/shared/release.lock"
flock -x 9
export NEWSHOT_ENV_FILE=$root/shared/.env RELEASE_SHA=$sha DEPLOY_IMAGE=news-hot:$sha
export DEPLOY_DB_IMAGE
DEPLOY_DB_IMAGE=$(cat "$root/shared/db-image-id")
dc() { docker compose -p news-hot --env-file "$NEWSHOT_ENV_FILE" -f "$1/deploy/news-hot/compose.yml" "${@:2}"; }
get() { node "$tool" get "$1" "$2"; }
current=$(readlink -f "$root/current")
[[ $current == "$root/releases/"* && -f $current/release.json ]] || { echo 'Missing verified current release' >&2; exit 1; }
current_sha=$(get "$current/release.json" sha)
[[ $current == "$root/releases/$current_sha" ]] || exit 1
phase=prepare
migration_started=false
cleanup_started=false
worker_was_running=false
previous_dc() { RELEASE_SHA=$current_sha DEPLOY_IMAGE=news-hot:$current_sha dc "$current" "$@"; }
restart_previous() {
  previous_dc up -d --no-deps api web >&2 || return $?
  if [[ $worker_was_running == true ]]; then previous_dc up -d --no-deps worker >&2; fi
}
failed() {
  result=$?
  trap - EXIT
  if (( result != 0 )) && [[ $phase != prepare ]]; then
    if [[ $phase == worker_preflight ]]; then
      if [[ $worker_was_running == true ]] && ! previous_dc start worker >&2; then
        printf '%s\n' "$sha" > "$root/shared/blocked-release"
        echo 'Previous worker could not restart; operator intervention required.' >&2
      fi
    elif [[ $migration_started == true || $cleanup_started == true ]]; then
      dc "$release" stop api worker web >&2 || true
      printf '%s\n' "$sha" > "$root/shared/blocked-release"
      echo 'Migration, history cleanup or subsequent validation failed. Application stays stopped; review backup and database before recovery.' >&2
    else
      # Stop a partially started candidate before returning to the previous version.
      dc "$release" stop api worker web >&2 || true
      if ! restart_previous; then
        printf '%s\n' "$sha" > "$root/shared/blocked-release"
        echo 'Previous application could not restart; operator intervention required.' >&2
      fi
    fi
  fi
  exit "$result"
}
trap failed EXIT
[[ ! -e $root/shared/blocked-release ]] || { echo 'A failed migration, history cleanup or recovery requires operator intervention' >&2; exit 1; }
node "$tool" verify "$sha" "$bundle"
if [[ ! -d $release ]]; then
  # The bundle is made with git archive, and must only contain relative repository paths.
  tar -tzf "$bundle/source.tar.gz" > "$bundle/source-paths.txt"
  if grep -Eq '(^/|(^|/)\.\.(/|$))' "$bundle/source-paths.txt"; then echo 'Unsafe source archive path' >&2; exit 1; fi
  mkdir -p "$release"
  tar -xzf "$bundle/source.tar.gz" -C "$release"
  cp "$bundle/release.json" "$release/release.json"
fi
node "$tool" verify "$sha" "$bundle" "$release"
cmp "$bundle/release.json" "$release/release.json"
gzip -dc "$bundle/app-image.tar.gz" | docker load >&2
[[ $(docker image inspect --format '{{.Id}}' "$DEPLOY_IMAGE") == "$(get "$bundle/release.json" appId)" ]] || { echo 'Loaded image identity mismatch' >&2; exit 1; }
dc "$release" config --quiet
dc "$current" exec -T db psql -X -U newshot -d newshot -At -v ON_ERROR_STOP=1 \
  -c 'SELECT name FROM schema_migrations ORDER BY name' > "$bundle/ledger.txt"
node "$tool" plan "$bundle/release.json" "$current/release.json" "$bundle/ledger.txt" "$current_sha" > "$bundle/plan.json"
needs_business_time_upgrade=$(get "$bundle/plan.json" needsBusinessTimeUpgrade)
needs_alert_cutover=$(get "$bundle/plan.json" needsAlertCutover)
if [[ $needs_business_time_upgrade == true ]]; then
  [[ -f $release/modules/reset-monitor/scripts/migrate-business-time.ts ]] || { echo 'Candidate lacks the business time conversion tool; running site unchanged' >&2; exit 1; }
  # Check the loaded candidate image too, without importing application code or touching the database.
  dc "$release" run --rm --no-deps --entrypoint node setup -e \
    'require("node:fs").accessSync("modules/reset-monitor/scripts/migrate-business-time.ts")' >&2
fi
if [[ $needs_alert_cutover == true ]]; then
  [[ -f $release/modules/reset-monitor/scripts/alert-cutover.ts ]] || { echo 'Candidate lacks the reset alert cutover tool; running site unchanged' >&2; exit 1; }
  dc "$release" run --rm --no-deps --entrypoint node setup modules/reset-monitor/scripts/alert-cutover.ts > "$bundle/alert-cutover-plan.json"
fi
history_transition=false
if [[ ! -f $current/scripts/cleanup-monitor-history.ts && -f $release/scripts/cleanup-monitor-history.ts ]]; then
  history_transition=true
  dc "$release" run --rm --no-deps --entrypoint node setup scripts/cleanup-monitor-history.ts > "$bundle/history-plan.json"
fi
# Keep the full data-removal preview private; prepare stdout remains one plan JSON object.
node - "$bundle/plan.json" "$history_transition" "$bundle/history-plan.json" <<'NODE'
const fs = require('fs');
const [file, transition, historyFile] = process.argv.slice(2);
const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
plan.historyTransition = transition === 'true';
plan.needsHistoryCleanup = false;
plan.historyFingerprint = '';
if (plan.historyTransition) {
  const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(history.fingerprint)) throw new Error('Invalid history preview fingerprint');
  const changes = ['deletedPosts', 'updatedPosts', 'deletedStates', 'updatedStates'];
  if (changes.some(key => !Array.isArray(history[key]))) throw new Error('Invalid history preview changes');
  plan.needsHistoryCleanup = changes.some(key => history[key].length > 0);
  plan.historyFingerprint = history.fingerprint;
}
fs.writeFileSync(file, JSON.stringify(plan) + '\n');
NODE
if [[ $command == prepare ]]; then
  cat "$bundle/plan.json"
  exit 0
fi
digest=$(get "$bundle/plan.json" approvalDigest)
needs_migration=$(get "$bundle/plan.json" needsMigration)
if [[ $needs_migration == true ]]; then
  [[ $approval =~ ^[a-f0-9]{64}$ && $approval == "$digest" ]] || { echo 'Migration approval missing or stale; running site unchanged' >&2; exit 1; }
elif [[ -n $approval && $approval != "$digest" ]]; then
  echo 'Release approval is stale' >&2; exit 1
fi
history_fingerprint=$(get "$bundle/plan.json" historyFingerprint)
needs_cleanup=$(get "$bundle/plan.json" needsHistoryCleanup)
if [[ $needs_cleanup == true ]]; then
  [[ $history_approval =~ ^[a-f0-9]{64}$ && $history_approval == "$history_fingerprint" ]] || { echo 'History cleanup approval missing or stale; running site unchanged' >&2; exit 1; }
elif [[ -n $history_approval && $history_approval != "$history_fingerprint" ]]; then
  echo 'History cleanup approval is stale' >&2; exit 1
fi
if [[ $current_sha == "$sha" ]]; then echo 'This release is already published' >&2; exit 0; fi
# Use the candidate's literal version without importing its application code.
recognizer=$release/modules/reset-monitor/backend/recognize.ts
prompt_version=
if [[ -f $recognizer ]]; then
  prompt_version=$(node - "$recognizer" <<'NODE'
const fs = require('fs');
const source = fs.readFileSync(process.argv[2], 'utf8');
if (!/\bthreadRecognitionVersion\b/.test(source)) process.exit(0);
const versions = source.match(/^export const threadRecognitionVersion\s*=\s*(['"])([a-zA-Z0-9._-]+)\1;[ \t]*\r?$/gm);
if (!versions || versions.length !== 1) throw new Error('Cannot determine candidate thread recognition prompt version');
console.log(versions[0].split(/['"]/)[1]);
NODE
  )
fi
worker_state=$(previous_dc ps --all --format '{{.State}}' worker)
case $worker_state in
  running) worker_was_running=true;;
  ''|created|exited) ;;
  *) echo 'Previous worker is restarting or in an unexpected state; release aborted' >&2; exit 1;;
esac
phase=worker_preflight
if [[ $worker_was_running == true ]]; then previous_dc stop worker >&2; fi
if [[ -n $prompt_version ]]; then
  # Match the candidate startup guard after the previous worker can no longer write tasks.
  if ! incompatible=$(previous_dc exec -T db psql -X -U newshot -d newshot -qAt \
    -v ON_ERROR_STOP=1 -v prompt_version="$prompt_version" <<'SQL'
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SELECT EXISTS (
  SELECT 1 FROM monitor_state WHERE starts_with(key, 'recognition:pending:')
    AND value->>'promptVersion' IS DISTINCT FROM :'prompt_version'
);
ROLLBACK;
SQL
  ); then
    echo 'Could not check pending thread recognition work; release aborted' >&2
    exit 1
  fi
  case $incompatible in
    f) ;;
    t) echo 'Incompatible pending thread recognition work; resolve it before deploying' >&2; exit 1;;
    *) echo 'Unexpected pending thread recognition check result; release aborted' >&2; exit 1;;
  esac
fi
if [[ $needs_alert_cutover == true ]]; then
  dc "$release" run --rm --no-deps --entrypoint node setup modules/reset-monitor/scripts/alert-cutover.ts --check >&2
fi
phase=stopping
previous_dc stop api web >&2
stamp=$(date -u +%Y%m%dT%H%M%SZ)
backup=$root/backups/$stamp-$sha
mkdir -p "$backup"
dc "$current" exec -T db pg_dump -U newshot -d newshot -Fc --no-owner > "$backup/newshot.dump"
dc "$current" exec -T db pg_restore --list < "$backup/newshot.dump" > /dev/null
docker run --rm --network none -v news-hot_data:/data:ro "$DEPLOY_IMAGE" sh -c \
  'cd /data; set --; for d in uploads feedback-screenshots; do if [ -d "$d" ]; then set -- "$@" "$d"; fi; done; if [ "$#" -eq 0 ]; then tar -czf - -T /dev/null; else tar -czf - "$@"; fi' > "$backup/files.tar.gz"
tar -tzf "$backup/files.tar.gz" > /dev/null
sha256sum "$backup/newshot.dump" "$backup/files.tar.gz" > "$backup/SHA256SUMS"
cp "$bundle/plan.json" "$backup/plan.json"
if [[ $history_transition == true ]]; then cp "$bundle/history-plan.json" "$backup/history-plan.json"; fi
if [[ $needs_alert_cutover == true ]]; then cp "$bundle/alert-cutover-plan.json" "$backup/alert-cutover-plan.json"; fi
if [[ $needs_migration == true ]]; then
  migration_started=true
  phase=migrating
  if [[ $needs_business_time_upgrade == true ]]; then
    dc "$release" run --rm --no-deps --entrypoint node setup scripts/migrate.ts --through 0146_monitor_actions_business_time.sql >&2
    # The CLI creates its output directory itself; mount a new private parent directory.
    mkdir "$backup/business-time"
    dc "$release" run --rm --no-deps --user "$(id -u):$(id -g)" \
      -v "$backup/newshot.dump:/run/newshot-backup.dump:ro" -v "$backup/business-time:/run/newshot-business-time" \
      --entrypoint node setup modules/reset-monitor/scripts/migrate-business-time.ts \
      --apply --worker-stopped --database-backup /run/newshot-backup.dump --output /run/newshot-business-time/apply >&2
  fi
  if [[ $needs_alert_cutover == true ]]; then
    dc "$release" run --rm --no-deps --user "$(id -u):$(id -g)" -v "$backup/newshot.dump:/run/newshot-backup.dump:ro" \
      --entrypoint node setup modules/reset-monitor/scripts/alert-cutover.ts --apply --worker-stopped --backup /run/newshot-backup.dump >&2
  fi
  dc "$release" run --rm --no-deps setup >&2
else
  dc "$release" run --rm --no-deps --entrypoint node setup scripts/seed.ts >&2
fi
if [[ $needs_cleanup == true ]]; then
  cleanup_started=true
  phase=cleaning
  dc "$release" run --rm --no-deps --user "$(id -u):$(id -g)" -v "$backup/newshot.dump:/run/newshot-backup.dump:ro" --entrypoint node setup \
    scripts/cleanup-monitor-history.ts --apply --fingerprint "$history_fingerprint" --backup /run/newshot-backup.dump >&2
fi
phase=starting
dc "$release" up -d --no-deps api web >&2
healthy=false
for ((i=0; i<90; i++)); do
  if curl --fail --silent --max-time 5 --output /dev/null http://127.0.0.1:3000/api/health; then healthy=true; break; fi
  sleep 2
done
[[ $healthy == true ]] || { echo 'Candidate health check failed' >&2; exit 1; }
dc "$release" run --rm --no-deps --entrypoint node setup scripts/smoke.ts --base http://web:3000 >&2
[[ $(dc "$release" exec -T web printenv AIHOT_RELEASE) == "$sha" ]] || { echo 'Web release identity mismatch' >&2; exit 1; }
if [[ $history_transition == false && $needs_alert_cutover == false && $worker_was_running == true ]]; then dc "$release" up -d --no-deps worker >&2; fi
# Commit publication only after all checks. The old symlink remains valid on every prior failure.
ln -s "$release" "$root/current.next"
mv -Tf "$root/current.next" "$root/current"
printf '%s\n' "$sha" > "$root/shared/published-sha"
phase=prepare
echo "Published $sha" >&2
