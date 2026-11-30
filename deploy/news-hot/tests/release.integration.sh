#!/usr/bin/env bash
# Exercise the actual release script with fake external processes. No live Docker,
# database, network, credentials, or repository modifications are involved.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tool=$here/../manifest.cjs
release_script=$here/../release.sh
package_script=$here/../package.sh
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
old_sha=$(printf '1%.0s' {1..40})
new_sha=$(printf '2%.0s' {1..40})
app_id=sha256:$(printf 'a%.0s' {1..64})
db_id=sha256:$(printf 'b%.0s' {1..64})
passed=0

# Optional Node wrapper supports WSL with Windows Node when Linux Node is absent.
if [[ -n ${NEWSHOT_TEST_NODE_EXE:-} ]]; then
  mkdir -p "$temp/node-bin"
  cat > "$temp/node-bin/node" <<'NODE'
#!/usr/bin/env bash
set -euo pipefail
args=()
for arg in "$@"; do
  if [[ $arg == /* && -e $arg ]]; then arg=$(wslpath -w "$arg"); fi
  args+=("$arg")
done
# WSL does not forward newly exported Linux variables to Windows processes automatically.
export WSLENV="${WSLENV:+$WSLENV:}TEST_HISTORY_FINGERPRINT:TEST_HISTORY_CHANGES"
exec "$NEWSHOT_TEST_NODE_EXE" "${args[@]}"
NODE
  chmod +x "$temp/node-bin/node"
  export PATH="$temp/node-bin:$PATH"
fi
command -v node > /dev/null

die() { echo "FAIL: $*" >&2; if [[ -f ${root:-}/output ]]; then cat "$root/output" >&2; fi; exit 1; }
assert_no_stop() { ! grep -q ' stop ' "$log" || die "$case_name stopped a running service"; }
assert_old_restart() {
  grep -q "$old_sha .* up -d --no-deps api web" "$log" || die "$case_name did not restore previous app";
  if [[ $TEST_WORKER_RUNNING == true ]]; then
    grep -q "$old_sha .* up -d --no-deps worker" "$log" || die "$case_name did not restore running worker";
  else
    ! grep -q ' up -d --no-deps worker' "$log" || die "$case_name started a stopped worker";
  fi
}
assert_current() { [[ $(readlink "$root/current") == "$root/releases/$1" ]] || die "$case_name published wrong release"; }
expect_failure() { if bash "$release_script" apply "$new_sha" "${1:-}" "${2:-}" > "$root/output" 2>&1; then die "$case_name unexpectedly succeeded"; fi; }
ok() { passed=$((passed + 1)); echo "PASS: $case_name"; }

fixture() {
  case_name=$1
  root=$temp/$case_name
  source=$root/source
  bundle=$root/incoming/$new_sha
  log=$root/docker.log
  mkdir -p "$root/shared" "$root/releases/$old_sha" "$root/bin" "$bundle" "$source/database/migrations" "$source/deploy/news-hot"
  : > "$log"
  : > "$root/shared/.env"
  : > "$root/shared/initialized"
  printf '%s\n' "$db_id" > "$root/shared/db-image-id"
  printf '0001_base.sql\n' > "$root/ledger"
  printf 'SELECT 1;\n' > "$source/database/migrations/0001_base.sql"
  printf 'services: {}\n' > "$source/deploy/news-hot/compose.yml"
  printf 'app-image\n' | gzip > "$bundle/app-image.tar.gz"
  printf 'db-image\n' | gzip > "$bundle/db-image.tar.gz"
  git -C "$source" init -q
  git -C "$source" add .
  git -C "$source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
  git -C "$source" archive HEAD | gzip > "$bundle/source.tar.gz"
  node "$tool" create "$old_sha" "$bundle" "$source" "$app_id" "$db_id"
  cp "$bundle/release.json" "$root/releases/$old_sha/release.json"
  mkdir -p "$root/releases/$old_sha/deploy/news-hot"
  cp "$source/deploy/news-hot/compose.yml" "$root/releases/$old_sha/deploy/news-hot/compose.yml"
  ln -s "$root/releases/$old_sha" "$root/current"
  cat > "$root/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
set -euo pipefail
printf '%s %s\n' "${RELEASE_SHA:-unset}" "$*" >> "$TEST_LOG"
if [[ $1 == load ]]; then cat >/dev/null; exit 0; fi
if [[ $1 == build || $1 == pull ]]; then exit 0; fi
if [[ $1 == save ]]; then
  if [[ $2 == news-hot:* ]]; then cat "$TEST_APP_ARCHIVE"; else cat "$TEST_DB_ARCHIVE"; fi
  exit 0
fi
if [[ $1 == image ]]; then printf '%s\n' "$TEST_APP_ID"; exit 0; fi
if [[ $1 == run ]]; then tar -czf - -T /dev/null; exit 0; fi
[[ $1 == compose ]] || exit 90
shift
while [[ $1 == -* ]]; do
  case $1 in -p|--env-file|-f) shift 2;; *) exit 91;; esac
done
case $1 in
  config) exit 0;;
  stop)
    if [[ $* == 'stop worker' ]]; then
      [[ $RELEASE_SHA == "$TEST_OLD_SHA" && $TEST_WORKER_RUNNING == true ]] || exit 27
      if flock -n "$NEWSHOT_ROOT/shared/release.lock" true; then exit 28; fi
      if [[ -n $TEST_PENDING_ON_STOP ]]; then printf '%s\n' "$TEST_PENDING_ON_STOP" > "$NEWSHOT_ROOT/pending-version"; fi
      touch "$NEWSHOT_ROOT/worker-stopped"
      [[ $FAIL_STAGE != stop_worker ]] || exit 29
    fi;;
  start)
    [[ $* == 'start worker' && $RELEASE_SHA == "$TEST_OLD_SHA" && -e $NEWSHOT_ROOT/worker-stopped ]] || exit 30
    [[ $FAIL_PREVIOUS_START != true ]] || exit 18;;
  ps)
    [[ $FAIL_STAGE != worker_state ]] || exit 17
    [[ $* == "ps --all --format {{.State}} worker" && $RELEASE_SHA == "$TEST_OLD_SHA" ]] || exit 36
    if [[ $FAIL_STAGE == worker_restarting ]]; then
      echo restarting
    elif [[ $TEST_WORKER_RUNNING == true ]]; then
      echo running
    else
      echo exited
    fi;;
  up)
    if [[ $FAIL_PREVIOUS_START == true && $RELEASE_SHA == "$TEST_OLD_SHA" ]]; then exit 18; fi
    if [[ $FAIL_STAGE == start && $RELEASE_SHA != "$TEST_OLD_SHA" ]]; then exit 15; fi;;
  exec)
    if [[ $* == *' db psql '*'SELECT name FROM schema_migrations ORDER BY name' ]]; then
      cat "$TEST_LEDGER"
    elif [[ $* == *' db psql '* ]]; then
      [[ $RELEASE_SHA == "$TEST_OLD_SHA" && $* == 'exec -T db psql -X -U newshot -d newshot -qAt -v ON_ERROR_STOP=1 -v prompt_version=reset-monitor-thread-2026-11-25.1' ]] || exit 31
      if flock -n "$NEWSHOT_ROOT/shared/release.lock" true; then exit 32; fi
      if [[ $TEST_WORKER_RUNNING == true && ! -e $NEWSHOT_ROOT/worker-stopped ]]; then exit 33; fi
      sql=$(cat)
      [[ $sql == *'BEGIN READ ONLY;'*'SELECT EXISTS ('*"starts_with(key, 'recognition:pending:')"*"value->>'promptVersion' IS DISTINCT FROM :'prompt_version'"*'ROLLBACK;' ]] || exit 34
      case $FAIL_STAGE in
        recognition_probe) exit 35;;
        recognition_output) printf 'invalid result\n'; exit 0;;
      esac
      if [[ ! -f $NEWSHOT_ROOT/pending-version || $(cat "$NEWSHOT_ROOT/pending-version") == reset-monitor-thread-2026-11-25.1 ]]; then
        printf 'f\n'
      else
        printf 't\n'
      fi
    elif [[ $* == *' db pg_dump '* ]]; then
      [[ $FAIL_STAGE != backup ]] || exit 12
      printf 'fake-database-dump\n'
    elif [[ $* == *' db pg_restore '* ]]; then
      cat >/dev/null
      [[ $FAIL_STAGE != backup_validation ]] || exit 19
    elif [[ $* == *' web printenv AIHOT_RELEASE'* ]]; then printf '%s\n' "$RELEASE_SHA";
    else exit 92; fi;;
  run)
    if [[ $* == *modules/reset-monitor/scripts/alert-cutover.ts* ]]; then
      case $* in
        *' --check')
          [[ $TEST_WORKER_RUNNING != true || -e $NEWSHOT_ROOT/worker-stopped ]] || exit 37
          [[ $FAIL_STAGE != alert_check ]] || exit 38;;
        *' --apply '*)
          [[ $* == *' --worker-stopped --backup /run/newshot-backup.dump' ]] || exit 39
          args=("$@")
          backup_file=
          for arg in "${args[@]}"; do
            if [[ $arg == *:/run/newshot-backup.dump:ro ]]; then backup_file=${arg%:/run/newshot-backup.dump:ro}; fi
          done
          [[ -s $backup_file && $FAIL_STAGE != alert_apply ]] || exit 40;;
      esac
      printf '{"legacyKeys":1,"deliveries":[]}\n'
    fi
    if [[ $* == *'accessSync("modules/reset-monitor/scripts/migrate-business-time.ts")'* && $FAIL_STAGE == business_tool ]]; then exit 20; fi
    if [[ $* == *'scripts/migrate.ts --through 0146_monitor_actions_business_time.sql'* && $FAIL_STAGE == business_cutoff ]]; then exit 21; fi
    if [[ $* == *'modules/reset-monitor/scripts/migrate-business-time.ts --apply '* ]]; then
      args=("$@")
      output_parent=
      backup_file=
      for ((i=0; i<${#args[@]}; i++)); do
        if [[ ${args[i]} == -v ]]; then
          volume=${args[i+1]}
          if [[ $volume == *:/run/newshot-business-time ]]; then output_parent=${volume%:/run/newshot-business-time}; fi
          if [[ $volume == *:/run/newshot-backup.dump:ro ]]; then backup_file=${volume%:/run/newshot-backup.dump:ro}; fi
        fi
      done
      [[ -s $backup_file && -d $output_parent && ! -e $output_parent/apply ]] || exit 22
      [[ $(stat -c %a "$output_parent") == 700 ]] || exit 23
      [[ $* == *'--worker-stopped --database-backup /run/newshot-backup.dump --output /run/newshot-business-time/apply'* ]] || exit 24
      mkdir "$output_parent/apply"
      printf '{"fakeConversion":true}\n' > "$output_parent/apply/report.json"
      [[ $FAIL_STAGE != business_conversion ]] || exit 25
    fi
    if [[ $* == *scripts/cleanup-monitor-history.ts* ]]; then
      if [[ $* == *' --apply '* ]]; then
        [[ $FAIL_STAGE != cleanup ]] || exit 16
      else
        node -e 'console.log(JSON.stringify({fingerprint:process.env.TEST_HISTORY_FINGERPRINT,deletedPosts:process.env.TEST_HISTORY_CHANGES === "true" ? [{monitor_id:"grok",id:"1"}] : [],updatedPosts:[],deletedStates:[],updatedStates:[]}))'
      fi
    fi
    if [[ $* == 'run --rm --no-deps setup' && $FAIL_STAGE == migration ]]; then exit 13; fi
    if [[ $* == *scripts/smoke.ts* && $FAIL_STAGE == smoke ]]; then exit 14; fi;;
  *) exit 93;;
esac
DOCKER
  cat > "$root/bin/curl" <<'CURL'
#!/usr/bin/env bash
[[ $FAIL_STAGE != health || $RELEASE_SHA == "$TEST_OLD_SHA" ]]
CURL
  cat > "$root/bin/sleep" <<'SLEEP'
#!/usr/bin/env bash
# Skip backoff time; curl is still executed by the real release script.
exit 0
SLEEP
  chmod +x "$root/bin/"*
  export NEWSHOT_ROOT=$root TEST_LOG=$log TEST_APP_ID=$app_id TEST_LEDGER=$root/ledger TEST_OLD_SHA=$old_sha FAIL_STAGE=none
  export TEST_WORKER_RUNNING=true TEST_HISTORY_FINGERPRINT=$(printf 'c%.0s' {1..64}) TEST_HISTORY_CHANGES=true FAIL_PREVIOUS_START=false TEST_PENDING_ON_STOP=
  export PATH="$root/bin:$PATH"
}

candidate() {
  if [[ ${1:-} == migration ]]; then printf 'SELECT 2;\n' > "$source/database/migrations/0002_next.sql"; fi
  git -C "$source" add .
  git -C "$source" -c user.name=Fixture -c user.email=fixture@example.invalid commit --allow-empty -qm candidate
  git -C "$source" archive HEAD | gzip > "$bundle/source.tar.gz"
  node "$tool" create "$new_sha" "$bundle" "$source" "$app_id" "$db_id"
}
approval() {
  bash "$release_script" prepare "$new_sha" > "$root/prepare.json" 2> "$root/prepare.log"
  node "$tool" get "$root/prepare.json" approvalDigest
}

package_fixture() (
  mode=$1
  fixture "package_$mode"
  cp "$tool" "$source/deploy/news-hot/manifest.cjs"
  git -C "$source" add .
  git -C "$source" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm package
  sha=$(git -C "$source" rev-parse HEAD)
  mkdir -p "$root/app/blobs/sha256" "$root/db"
  app_config=$(printf 'app-config' | sha256sum | cut -d' ' -f1)
  db_config=$(printf 'db-config' | sha256sum | cut -d' ' -f1)
  printf 'app-config' > "$root/app/blobs/sha256/$app_config"
  head -c 262144 /dev/zero > "$root/app/layer.tar"
  printf 'db-config' > "$root/db/$db_config.json"
  app_tag="docker.io/library/news-hot:$sha"
  if [[ $mode == missing_tag ]]; then app_tag=news-hot:wrong; fi
  printf '[{"Config":"blobs/sha256/%s","RepoTags":["%s"]}' "$app_config" "$app_tag" > "$root/app/manifest.json"
  if [[ $mode == duplicate_tag ]]; then printf ',{"Config":"blobs/sha256/%s","RepoTags":["%s"]}' "$app_config" "$app_tag" >> "$root/app/manifest.json"; fi
  printf ']\n' >> "$root/app/manifest.json"
  printf '[{"Config":"%s.json","RepoTags":["postgres:18-alpine"]}]\n' "$db_config" > "$root/db/manifest.json"
  tar -cf "$root/app.tar" -C "$root/app" manifest.json "blobs/sha256/$app_config" layer.tar
  tar -cf "$root/db.tar" -C "$root/db" manifest.json "$db_config.json"
  export TEST_APP_ARCHIVE=$root/app.tar TEST_DB_ARCHIVE=$root/db.tar TEST_APP_ID=sha256:$(printf 'f%.0s' {1..64})
  cd "$source"
  if [[ $mode == config_identity ]]; then
    bash "$package_script" "$sha" "$root/packaged" > "$root/output" 2>&1 || die 'package failed'
    [[ $(node "$tool" get "$root/packaged/release.json" appId) == "sha256:$app_config" ]] || die 'package used OCI index instead of app config'
    [[ $(node "$tool" get "$root/packaged/release.json" dbId) == "sha256:$db_config" ]] || die 'package lost classic DB config'
  else
    if bash "$package_script" "$sha" "$root/packaged" > "$root/output" 2>&1; then die 'invalid image manifest packaged successfully'; fi
    [[ ! -e $root/packaged/release.json ]] || die 'invalid image manifest produced a release manifest'
  fi
  ! grep -q ' image inspect ' "$log" || die 'package inferred identity from Docker image store'
)
for package_mode in config_identity missing_tag duplicate_tag; do
  package_fixture "$package_mode"
  case_name=package_$package_mode
  ok
done

fixture missing_approval
candidate migration
expect_failure
assert_no_stop
assert_current "$old_sha"
grep -q 'approval missing or stale' "$root/output" || die 'missing approval reason absent'
ok

fixture stale_approval
candidate migration
approved=$(approval)
printf '0002_next.sql\n' >> "$root/ledger"
expect_failure "$approved"
assert_no_stop
assert_current "$old_sha"
grep -q 'approval is stale' "$root/output" || die 'stale approval reason absent'
ok

recognition_candidate() {
  local recognizer=modules/reset-monitor/backend/recognize.ts
  mkdir -p "$source/$(dirname "$recognizer")" "$root/releases/$old_sha/$(dirname "$recognizer")"
  printf 'export const threadRecognitionVersion = "reset-monitor-thread-2026-11-11.3";\n' > "$root/releases/$old_sha/$recognizer"
  printf 'export const threadRecognitionVersion = "reset-monitor-thread-2026-11-25.1";\n' > "$source/$recognizer"
  candidate "$@"
}

assert_preflight_abort() {
  assert_current "$old_sha"
  [[ ! -e $root/backups && ! -e $root/shared/published-sha && ! -e $root/current.next ]] || die "$case_name reached backup or publication"
  ! grep -Eq ' stop api| (up|start).* (api|web)( |$)| pg_dump | run --rm' "$log" || die "$case_name touched API/web or reached backup or setup"
}

fixture recognition_pending_from_worker_shutdown
recognition_candidate migration
approved=$(approval)
! grep -Eq ' stop |prompt_version=' "$log" || die 'prepare ran the apply-only preflight'
export TEST_PENDING_ON_STOP=reset-monitor-thread-2026-11-11.3
expect_failure "$approved"
assert_preflight_abort
grep -q 'Incompatible pending thread recognition work' "$root/output" || die 'missing pending-work diagnosis'
grep -q "$old_sha .* start worker$" "$log" || die 'preflight did not restart the old worker'
[[ ! -e $root/shared/blocked-release ]] || die 'recoverable pending work blocked future attempts'
ok

for stage in recognition_probe recognition_output stop_worker; do
  fixture "$stage"
  recognition_candidate
  export FAIL_STAGE=$stage
  expect_failure
  assert_preflight_abort
  grep -q "$old_sha .* start worker$" "$log" || die "$case_name did not restart the old worker"
  case $stage in
    recognition_probe) grep -q 'Could not check pending thread recognition work' "$root/output" || die 'missing probe error';;
    recognition_output) grep -q 'Unexpected pending thread recognition check result' "$root/output" || die 'missing probe output error';;
    stop_worker) ! grep -q 'prompt_version=' "$log" || die 'probe ran before successful worker shutdown';;
  esac
  ok
done

fixture recognition_pending_stopped_worker
recognition_candidate
export TEST_WORKER_RUNNING=false
printf 'missing promptVersion\n' > "$root/pending-version"
expect_failure
assert_no_stop
assert_preflight_abort
grep -q 'Incompatible pending thread recognition work' "$root/output" || die 'missing-version work did not block'
! grep -Eq ' (start|up).* worker$' "$log" || die 'preflight restarted an already-stopped worker'
ok

fixture recognition_worker_restarting
recognition_candidate
export FAIL_STAGE=worker_restarting
expect_failure
assert_no_stop
assert_preflight_abort
! grep -Eq 'prompt_version=| start worker' "$log" || die 'preflight treated a restarting worker as stopped'
grep -q 'Previous worker is restarting' "$root/output" || die 'missing restarting worker diagnosis'
ok

fixture recognition_candidate_version_invalid
recognition_candidate
# Rebuild the bundle with a declaration that cannot be read without executing code.
printf 'export const threadRecognitionVersion = getVersion();\n' > "$source/modules/reset-monitor/backend/recognize.ts"
candidate
expect_failure
assert_no_stop
assert_preflight_abort
grep -q 'Cannot determine candidate thread recognition prompt version' "$root/output" || die 'missing invalid version diagnosis'
ok

fixture recognition_preflight_worker_restart_failure
recognition_candidate
export FAIL_STAGE=recognition_probe FAIL_PREVIOUS_START=true
expect_failure
assert_preflight_abort
[[ $(cat "$root/shared/blocked-release") == "$new_sha" ]] || die 'failed worker recovery did not block future attempts'
grep -q 'Previous worker could not restart' "$root/output" || die 'missing worker recovery error'
ok

fixture recognition_matching_pending_version
recognition_candidate
# The previous release may lack version metadata, but its database is still checked.
rm "$root/releases/$old_sha/modules/reset-monitor/backend/recognize.ts"
printf 'reset-monitor-thread-2026-11-25.1\n' > "$root/pending-version"
bash "$release_script" apply "$new_sha" > "$root/output" 2>&1 || die 'compatible pending work blocked release'
assert_current "$new_sha"
node - "$log" <<'NODE'
const lines = require('node:fs').readFileSync(process.argv[2], 'utf8').trim().split(/\r?\n/);
const stop = lines.findIndex(line => line.endsWith(' stop worker'));
const probe = lines.findIndex(line => line.includes('prompt_version='));
const stopSite = lines.findIndex(line => line.endsWith(' stop api web'));
const backup = lines.findIndex(line => line.includes(' db pg_dump '));
if (!(stop >= 0 && probe === stop + 1 && stopSite === probe + 1 && backup > stopSite)) {
  throw new Error('Expected worker shutdown, recognition probe, API/web shutdown, then backup');
}
NODE
ok

fixture backup_failure
candidate
export FAIL_STAGE=backup
expect_failure
assert_old_restart
assert_current "$old_sha"
[[ ! -e $root/shared/blocked-release ]] || die 'backup failure falsely marked a failed migration'
ok

fixture migration_failure
candidate migration
approved=$(approval)
export FAIL_STAGE=migration
expect_failure "$approved"
grep -q "$new_sha .* stop api worker web" "$log" || die 'failed migration did not stop candidate'
! grep -q ' up -d --no-deps ' "$log" || die 'failed migration restarted an application'
[[ $(cat "$root/shared/blocked-release") == "$new_sha" ]] || die 'migration failure marker missing'
assert_current "$old_sha"
ok

fixture ordinary_success
# Early releases had a recognizer before versioned thread recognition was added.
mkdir -p "$source/modules/reset-monitor/backend"
printf 'export function recognize() {}\n' > "$source/modules/reset-monitor/backend/recognize.ts"
candidate
bash "$release_script" apply "$new_sha" > "$root/output" 2>&1 || { cat "$root/output" >&2; die 'ordinary update failed'; }
assert_current "$new_sha"
! grep -q 'prompt_version=' "$log" || die 'legacy candidate ran a thread recognition probe'
[[ $(cat "$root/shared/published-sha") == "$new_sha" ]] || die 'published SHA missing'
[[ -s $(find "$root/backups" -name newshot.dump -print -quit) ]] || die 'database backup missing'
ok

fixture web_health_failure
candidate
export FAIL_STAGE=health
expect_failure
assert_old_restart
assert_current "$old_sha"
[[ ! -e $root/shared/blocked-release ]] || die 'health failure falsely blocked recovered release'
ok

fixture web_start_failure
candidate
export FAIL_STAGE=start
expect_failure
assert_old_restart
assert_current "$old_sha"
[[ ! -e $root/shared/blocked-release ]] || die 'start failure falsely blocked recovered release'
ok

fixture migrated_release_health_failure
candidate migration
approved=$(approval)
export FAIL_STAGE=health
expect_failure "$approved"
! grep -q "$old_sha .* up -d --no-deps " "$log" || die 'post-migration validation failure restored old app'
[[ $(cat "$root/shared/blocked-release") == "$new_sha" ]] || die 'post-migration failure marker missing'
assert_current "$old_sha"
# Subsequent attempts must not touch the database or restart any service.
: > "$log"
expect_failure "$approved"
[[ ! -s $log ]] || die 'blocked release touched Docker on retry'
ok

fixture tampered_artifact
candidate
printf 'tamper' >> "$bundle/app-image.tar.gz"
expect_failure
assert_no_stop
assert_current "$old_sha"
ok

fixture loaded_image_identity_mismatch
candidate
export TEST_APP_ID=sha256:$(printf 'f%.0s' {1..64})
expect_failure
assert_no_stop
assert_current "$old_sha"
grep -q 'Loaded image identity mismatch' "$root/output" || die 'loaded image identity check was bypassed'
ok

history_candidate() {
  mkdir -p "$source/scripts"
  printf '// History cleanup entrypoint\n' > "$source/scripts/cleanup-monitor-history.ts"
  candidate "${1:-}"
}
history_approval() {
  bash "$release_script" prepare "$new_sha" > "$root/prepare.json" 2> "$root/prepare.log"
  node "$tool" get "$root/prepare.json" historyFingerprint
}
assert_blocked() {
  [[ $(cat "$root/shared/blocked-release") == "$new_sha" ]] || die "$case_name did not block release"
  ! grep -q "$old_sha .* up -d --no-deps " "$log" || die "$case_name restored incompatible old app"
  assert_current "$old_sha"
}

fixture history_missing_approval
history_candidate
expect_failure
assert_no_stop
grep -q 'History cleanup approval missing or stale' "$root/output" || die 'history approval reason missing'
ok

fixture history_stale_approval
history_candidate
approved_history=$(history_approval)
export TEST_HISTORY_FINGERPRINT=$(printf 'd%.0s' {1..64})
expect_failure '' "$approved_history"
assert_no_stop
ok

fixture independent_approvals
history_candidate migration
approved_history=$(history_approval)
approved=$(node "$tool" get "$root/prepare.json" approvalDigest)
expect_failure "$approved" "$approved"
assert_no_stop
expect_failure "$approved_history" "$approved_history"
assert_no_stop
ok

fixture history_success
history_candidate
approved_history=$(history_approval)
bash "$release_script" apply "$new_sha" '' "$approved_history" > "$root/output" 2>&1 || { cat "$root/output" >&2; die 'history update failed'; }
assert_current "$new_sha"
! grep -q ' up -d --no-deps worker' "$log" || die 'history update started worker'
node - "$log" <<'NODE'
const fs = require('fs');
const log = fs.readFileSync(process.argv[2], 'utf8').split('\n');
const steps = [' stop worker', ' stop api web', ' db pg_dump ', ' db pg_restore ', 'scripts/cleanup-monitor-history.ts --apply', ' up -d --no-deps api web', 'scripts/smoke.ts'];
let previous = -1;
for (const step of steps) {
  const index = log.findIndex(line => line.includes(step));
  if (index <= previous) throw new Error('Invalid deployment order: ' + step);
  previous = index;
}
if (!log.some(line => /-v .*newshot\.dump:\/run\/newshot-backup\.dump:ro/.test(line))) throw new Error('Backup must be mounted read-only');
if (!log.some(line => /--user \d+:\d+ .*scripts\/cleanup-monitor-history.ts --apply/.test(line))) throw new Error('Cleanup must use the backup owner numeric UID/GID');
NODE
[[ -s $bundle/history-plan.json ]] || die 'private history preview missing'
ok

fixture history_no_changes
history_candidate
export TEST_HISTORY_CHANGES=false
bash "$release_script" apply "$new_sha" > "$root/output" 2>&1 || { cat "$root/output" >&2; die 'empty history plan required approval'; }
! grep -q 'scripts/cleanup-monitor-history.ts --apply' "$log" || die 'empty history plan was applied'
! grep -q ' up -d --no-deps worker' "$log" || die 'history transition started worker'
assert_current "$new_sha"
ok

fixture history_backup_validation_failure
history_candidate
approved_history=$(history_approval)
export FAIL_STAGE=backup_validation
expect_failure '' "$approved_history"
! grep -q 'scripts/cleanup-monitor-history.ts --apply' "$log" || die 'unverified backup reached cleanup'
assert_old_restart
assert_current "$old_sha"
[[ ! -e $root/shared/blocked-release ]] || die 'backup validation failure falsely blocked rollback'
ok

for stage in cleanup smoke; do
  fixture "history_${stage}_failure"
  history_candidate
  approved_history=$(history_approval)
  export FAIL_STAGE=$stage
  expect_failure '' "$approved_history"
  assert_blocked
  ! grep -q ' up -d --no-deps worker' "$log" || die 'failed cleanup release started worker'
  ok
done

for stage in none backup health start; do
  fixture "stopped_worker_${stage}"
  export TEST_WORKER_RUNNING=false FAIL_STAGE=$stage
  candidate
  if [[ $stage == none ]]; then
    bash "$release_script" apply "$new_sha" > "$root/output" 2>&1 || { cat "$root/output" >&2; die 'ordinary update with stopped worker failed'; }
    assert_current "$new_sha"
  else
    expect_failure
    assert_old_restart
    assert_current "$old_sha"
  fi
  ! grep -q ' up -d --no-deps worker' "$log" || die 'ordinary release started stopped worker'
  ok
done

fixture later_posts_only_release
mkdir -p "$root/releases/$old_sha/scripts" "$source/scripts"
printf '// Already installed\n' > "$root/releases/$old_sha/scripts/cleanup-monitor-history.ts"
cp "$root/releases/$old_sha/scripts/cleanup-monitor-history.ts" "$source/scripts/cleanup-monitor-history.ts"
candidate
bash "$release_script" apply "$new_sha" > "$root/output" 2>&1 || { cat "$root/output" >&2; die 'later posts-only release failed'; }
! grep -q scripts/cleanup-monitor-history.ts "$log" || die 'later release repeated history cleanup'
grep -q "$new_sha .* up -d --no-deps worker" "$log" || die 'later release did not preserve running worker'
assert_current "$new_sha"
ok

fixture worker_state_unknown
candidate
export FAIL_STAGE=worker_state
expect_failure
assert_no_stop
assert_current "$old_sha"
ok

fixture previous_restart_failure
candidate
export FAIL_STAGE=health FAIL_PREVIOUS_START=true
expect_failure
[[ $(cat "$root/shared/blocked-release") == "$new_sha" ]] || die 'failed previous restart did not block release'
assert_current "$old_sha"
ok

business_candidate() {
  mkdir -p "$source/modules/reset-monitor/migrations" "$source/modules/reset-monitor/scripts"
  for name in 0146_monitor_actions_business_time 0147_monitor_actions_business_time_check 0148_monitor_actions_validate_business_time 0149_monitor_actions_structured_sources_check 0150_monitor_actions_validate_structured_sources 0151_monitor_actions_drop_scalar_sources_check 0152_monitor_actions_drop_scalar_time 0153_monitor_actions_rename_business_time; do
    printf 'SELECT 1;\n' > "$source/modules/reset-monitor/migrations/$name.sql"
  done
  if [[ ${1:-} != missing ]]; then printf '// Conversion entrypoint\n' > "$source/modules/reset-monitor/scripts/migrate-business-time.ts"; fi
  candidate
}

fixture business_missing_source_tool
business_candidate missing
expect_failure
assert_no_stop
assert_current "$old_sha"
grep -q 'lacks the business time conversion tool' "$root/output" || die 'missing conversion tool reason absent'
ok

fixture business_missing_image_tool
business_candidate
export FAIL_STAGE=business_tool
expect_failure
assert_no_stop
assert_current "$old_sha"
ok

fixture business_missing_approval
business_candidate
expect_failure
assert_no_stop
ok

fixture business_stale_approval
business_candidate
approved=$(approval)
[[ $(node "$tool" get "$root/prepare.json" needsBusinessTimeUpgrade) == true ]] || die 'conversion absent from plan'
printf '0146_monitor_actions_business_time.sql\n' >> "$root/ledger"
expect_failure "$approved"
assert_no_stop
ok

for state in legacy partial empty; do
  fixture "business_success_$state"
  business_candidate
  if [[ $state == partial ]]; then printf '0146_monitor_actions_business_time.sql\n' >> "$root/ledger"; fi
  if [[ $state == empty ]]; then : > "$root/ledger"; fi
  approved=$(approval)
  : > "$log"
  bash "$release_script" apply "$new_sha" "$approved" > "$root/output" 2>&1 || { cat "$root/output" >&2; die 'business time update failed'; }
  assert_current "$new_sha"
  node - "$log" <<'NODE'
const fs = require('fs');
const log = fs.readFileSync(process.argv[2], 'utf8').split('\n');
const steps = ['accessSync(', ' stop worker', ' stop api web', ' db pg_dump ', ' db pg_restore ', ' run --rm --network none ', 'scripts/migrate.ts --through 0146_monitor_actions_business_time.sql', 'modules/reset-monitor/scripts/migrate-business-time.ts --apply', ' run --rm --no-deps setup', ' up -d --no-deps api web', 'scripts/smoke.ts'];
let previous = -1;
for (const step of steps) {
  const index = log.findIndex(line => line.includes(step));
  if (index <= previous) throw new Error('Invalid business time deployment order: ' + step);
  previous = index;
}
const conversion = log.find(line => line.includes('migrate-business-time.ts --apply'));
if (!/--user \d+:\d+ /.test(conversion)) throw new Error('Conversion must use backup owner UID/GID');
if (!/-v .*newshot\.dump:\/run\/newshot-backup\.dump:ro/.test(conversion)) throw new Error('Conversion backup must be read-only');
if (!conversion.includes('/business-time:/run/newshot-business-time ')) throw new Error('Conversion needs a writable private output parent');
NODE
  [[ -s $(find "$root/backups" -name report.json -print -quit) ]] || die 'conversion report was not preserved with backup'
  ok
done

for stage in business_cutoff business_conversion migration health; do
  fixture "business_${stage}_failure"
  business_candidate
  approved=$(approval)
  export FAIL_STAGE=$stage
  : > "$log"
  expect_failure "$approved"
  assert_blocked
  ! grep -q ' up -d --no-deps worker' "$log" || die 'failed business time release started worker'
  if [[ $stage == business_cutoff ]]; then
    ! grep -q 'migrate-business-time.ts --apply' "$log" || die 'failed cutoff reached conversion'
  fi
  if [[ $stage == business_cutoff || $stage == business_conversion ]]; then
    ! grep -q ' run --rm --no-deps setup$' "$log" || die 'failed conversion reached final migrations'
  fi
  : > "$log"
  expect_failure "$approved"
  [[ ! -s $log ]] || die 'blocked conversion retry touched Docker'
  ok
done

fixture business_backup_validation_failure
business_candidate
approved=$(approval)
export FAIL_STAGE=backup_validation
expect_failure "$approved"
assert_old_restart
! grep -q 'scripts/migrate.ts --through' "$log" || die 'invalid backup reached cutoff'
[[ ! -e $root/shared/blocked-release ]] || die 'pre-migration backup failure blocked recovery'
ok

fixture business_already_converted
business_candidate
find "$source/modules/reset-monitor/migrations" -name '*.sql' -printf '%f\n' | sort >> "$root/ledger"
bash "$release_script" apply "$new_sha" > "$root/output" 2>&1 || { cat "$root/output" >&2; die 'already converted release failed'; }
! grep -q 'migrate-business-time.ts' "$log" || die 'already converted release repeated conversion'
grep -q 'scripts/seed.ts' "$log" || die 'ordinary release did not seed'
assert_current "$new_sha"
ok

fixture ordinary_migration_success
candidate migration
approved=$(approval)
bash "$release_script" apply "$new_sha" "$approved" > "$root/output" 2>&1 || { cat "$root/output" >&2; die 'ordinary migration failed'; }
! grep -q 'migrate-business-time.ts\|scripts/migrate.ts --through' "$log" || die 'ordinary migration ran business conversion'
[[ $(grep -c ' run --rm --no-deps setup$' "$log") == 1 ]] || die 'ordinary migration setup changed'
assert_current "$new_sha"
ok

for stage in success alert_check alert_apply; do
  fixture "alert_cutover_$stage"
  mkdir -p "$source/modules/reset-monitor/migrations" "$source/modules/reset-monitor/scripts"
  printf 'DROP TABLE IF EXISTS monitor_webhook_deliveries;\n' > "$source/modules/reset-monitor/migrations/0162_reset_alert_drop_webhook_deliveries.sql"
  : > "$source/modules/reset-monitor/scripts/alert-cutover.ts"
  candidate
  approved=$(approval)
  [[ $(node "$tool" get "$root/prepare.json" needsAlertCutover) == true ]] || die 'alert cutover missing from approval plan'
  [[ -s $bundle/alert-cutover-plan.json ]] || die 'alert cutover inventory missing'
  : > "$log"
  if [[ $stage == success ]]; then
    bash "$release_script" apply "$new_sha" "$approved" > "$root/output" 2>&1 || die 'alert migration failed'
    assert_current "$new_sha"
    node - "$log" <<'NODE'
const lines = require('fs').readFileSync(process.argv[2], 'utf8').split('\n');
const steps = [' stop worker', 'alert-cutover.ts --check', ' stop api web', ' db pg_dump ', ' db pg_restore ', 'alert-cutover.ts --apply', ' run --rm --no-deps setup', ' up -d --no-deps api web'];
let previous = -1;
for (const step of steps) {
  const index = lines.findIndex(line => line.includes(step));
  if (index <= previous) throw new Error('Invalid alert cutover order: ' + step);
  previous = index;
}
NODE
    ! grep -q ' up -d --no-deps worker' "$log" || die 'alert cutover restarted worker'
  else
    export FAIL_STAGE=$stage
    expect_failure "$approved"
    assert_current "$old_sha"
    ! grep -q ' run --rm --no-deps setup$' "$log" || die 'failed alert cutover reached migrations'
    if [[ $stage == alert_check ]]; then
      ! grep -q ' stop api web' "$log" || die 'preflight stopped API/web'
      grep -q ' start worker' "$log" || die 'preflight did not restore the previous worker'
    else
      assert_blocked
    fi
  fi
  ok
done

echo "$passed release integration scenarios passed"
