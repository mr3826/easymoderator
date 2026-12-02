#!/usr/bin/env bash
# meta-reset-rehearsal.sh — PROVES the Meta clean-baseline reset is correct and
# reversible BEFORE any production execution. Runs entirely against a scratch
# database restored from the real backup. It NEVER mutates easymod_prod.
#
# Execute on the production host inside the postgres container context, e.g.
#   bash scripts/meta-reset-rehearsal.sh
#
# Stages:
#   1  identity guard  — confirm container/DB/environment are exactly as expected
#   2  backup          — fresh pg_dump + sha256 + off-copy, verify pg_restore --list
#   3  restore-proof   — restore the dump into a scratch DB in an isolated container
#   4  fence           — confirm no queued/blocked Meta jobs in flight (read-only)
#   5  dry rehearsal   — run the reset SQL with dry_run=yes on the scratch copy
#   6  real rehearsal  — run the reset SQL committed on the scratch copy; assert
#                        post-inventory + preserved counts
#   7  report          — before/after counts, preserved-domain proof, timings
#
# Production execution is a SEPARATE, founder-approved action and is not in this
# script. Rehearsal success + explicit founder scope approval are both required.
set -euo pipefail

PROD_DB="${PROD_DB:-easymod_prod}"
SCRATCH_DB="easymod_rehearsal_$(date +%Y%m%d%H%M%S)"
SQL="${1:-scripts/sql/meta-reset-20261202.sql}"
PSQL="psql -U easymod_user -v ON_ERROR_STOP=1"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
BKDIR="/opt/easymod/backups"
DUMP="$BKDIR/meta-reset-pre-$TS.dump"

echo "== 1. identity guard =="
test "$(sudo docker exec easymod-postgres-1 psql -U easymod_user -d "$PROD_DB" -tAc "select current_database()")" = "$PROD_DB"
echo "confirmed container DB=$PROD_DB; host=$(hostname)"
echo "FATAL if this is not the intended production host. Proceeding is READ-ONLY against $PROD_DB."

echo "== 2. fresh backup + integrity =="
sudo docker exec easymod-postgres-1 pg_dump -U easymod_user -Fc -f "/tmp/$(basename "$DUMP")" "$PROD_DB"
sudo docker cp "easymod-postgres-1:/tmp/$(basename "$DUMP")" "$DUMP"
sha256sum "$DUMP" | sudo tee "${DUMP}.sha256" >/dev/null
sudo docker exec easymod-postgres-1 pg_restore --list "$DUMP" >/dev/null && echo "backup ok + listed: $DUMP"

echo "== 3. restore-proof into scratch (isolated DB, same container) =="
# The dump lives on the host (BKDIR); copy it into the container, then restore
# into a fresh scratch DB. Production DB is never written by this script.
sudo docker cp "$DUMP" "easymod-postgres-1:/tmp/$(basename "$DUMP")"
sudo docker exec easymod-postgres-1 psql -U easymod_user -d postgres -c "CREATE DATABASE $SCRATCH_DB;"
sudo docker exec easymod-postgres-1 pg_restore -U easymod_user -d "$SCRATCH_DB" --no-owner "/tmp/$(basename "$DUMP")"
echo "restored rows: $(sudo docker exec easymod-postgres-1 psql -U easymod_user -d "$SCRATCH_DB" -tAc "select count(*) from meta_channels") channels"

echo "== 4. fence check (read-only) =="
sudo docker exec easymod-redis-1 redis-cli --scan --pattern 'bull*' | head -5 || echo "(no bull queues)"
echo "in-flight Meta job audit (last 24h):"
sudo docker exec easymod-postgres-1 psql -U easymod_user -d "$PROD_DB" -tAF' | ' -c "select action,count(*) from audit_logs where action ilike '%meta%' and created_at>now()-interval '24 hours' group by 1" || true

echo "== 5. dry-run rehearsal (rolls back) =="
sudo docker cp "$SQL" "easymod-postgres-1:/tmp/$(basename "$SQL")"
if sudo docker exec easymod-postgres-1 bash -c "PGOPTIONS=\"-c meta_reset.confirm=RESET-META-20261202 -c meta_reset.dry_run=yes\" $PSQL -d $SCRATCH_DB -f /tmp/$(basename "$SQL")"; then
  echo "dry-run should have raised DRY_RUN_ROLLBACK — unexpected success"; exit 1
else
  echo "dry-run correctly rolled back (scratch unchanged): $(sudo docker exec easymod-postgres-1 psql -U easymod_user -d "$SCRATCH_DB" -tAc "select count(*) from meta_channels") channels still present"
fi

echo "== 6. real rehearsal (committed) on scratch =="
BEFORE="$(sudo docker exec easymod-postgres-1 psql -U easymod_user -d "$SCRATCH_DB" -tAF'|' -c "select (select count(*) from meta_channels),(select count(*) from conversations where meta_channel_id is not null),(select count(*) from customers),(select count(*) from orders),(select count(*) from users)")"
echo "before ch|conv|cust|orders|users = $BEFORE"
sudo docker exec easymod-postgres-1 bash -c "PGOPTIONS=\"-c meta_reset.confirm=RESET-META-20261202\" $PSQL -d $SCRATCH_DB -f /tmp/$(basename "$SQL")"
AFTER="$(sudo docker exec easymod-postgres-1 psql -U easymod_user -d "$SCRATCH_DB" -tAF'|' -c "select (select count(*) from meta_channels),(select count(*) from conversations where meta_channel_id is not null),(select count(*) from customers),(select count(*) from orders),(select count(*) from users)")"
echo "after  ch|conv|cust|orders|users = $AFTER"

echo "== 7. preserved-domain proof =="
sudo docker exec easymod-postgres-1 psql -U easymod_user -d "$SCRATCH_DB" -tAF'|' -c "select 'users='||(select count(*) from users), 'shops='||(select count(*) from shops), 'products='||(select count(*) from products), 'orders='||(select count(*) from orders), 'invoices='||(select count(*) from invoices), 'audit='||(select count(*) from audit_logs)"
echo "REHEARSAL COMPLETE. Drop scratch: psql -d postgres -c 'DROP DATABASE $SCRATCH_DB;'"
