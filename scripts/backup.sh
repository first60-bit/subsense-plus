#!/usr/bin/env bash
# Nightly consistent backup of SubSense+ persistent data (custom subtitles, AI translations, sync refs).
# Uses SQLite VACUUM INTO inside the container so WAL state is captured consistently.
set -euo pipefail
BACKUP_DIR="${BACKUP_DIR:-./backups/subsense}"
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR"

docker exec subsense sh -c 'mkdir -p /tmp/bk && rm -f /tmp/bk/*'
docker exec subsense node -e "
const { createClient } = require('@libsql/client');
(async () => {
  for (const name of ['meta']) {
    const c = createClient({ url: 'file:/app/data/subsense-' + name + '.db' });
    await c.execute(\"VACUUM INTO '/tmp/bk/subsense-\" + name + \".db'\");
    c.close();
  }
})().catch(e => { console.error(e.message); process.exit(1); });
"
docker cp subsense:/tmp/bk/subsense-meta.db "$BACKUP_DIR/subsense-meta-$STAMP.db"
docker exec subsense rm -rf /tmp/bk
gzip -f "$BACKUP_DIR/subsense-meta-$STAMP.db"
cp ${APP_DIR:-.}/.env "$BACKUP_DIR/env-$STAMP.bak" && chmod 600 "$BACKUP_DIR/env-$STAMP.bak"

find "$BACKUP_DIR" -type f \( -name 'subsense-meta-*.db.gz' -o -name 'env-*.bak' \) -mtime +"$KEEP_DAYS" -delete
echo "[$(date -Is)] backup ok: $BACKUP_DIR/subsense-meta-$STAMP.db.gz ($(du -h "$BACKUP_DIR/subsense-meta-$STAMP.db.gz" | cut -f1))"
