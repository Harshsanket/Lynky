#!/bin/sh
set -eu
# This container has no external network or host mounts. Only its size-limited tmpfs fills.
fixture_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(CDPATH= cd -- "$fixture_dir/../../.." && pwd)
runner_image=$(printenv LAB_RUNNER_IMAGE || printf '%s' lynky-audit-disk-runner:local)
if ! docker image inspect "$runner_image" >/dev/null 2>&1; then
  docker build -f "$fixture_dir/Dockerfile" -t "$runner_image" "$repo"
fi

db_image=lynky-audit-mongo:local
docker build -t "$db_image" - < "$fixture_dir/mongo.Dockerfile"
name=lynky-lab-disk-$(date +%s)-$$
holder="$name-volume-holder"
cleanup() {
  docker rm -f "$name" "$holder" >/dev/null 2>&1 || true
  docker volume rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker volume create --driver local --opt type=tmpfs --opt device=tmpfs --opt o=size=384m,uid=1000,gid=1000 "$name" >/dev/null
# Keep the bounded volume mounted so it survives a mongod restart within this run.
docker run -d --name "$holder" --network none \
  --mount "type=volume,source=$name,target=/bounded,volume-nocopy" --entrypoint sleep "$db_image" infinity >/dev/null
docker run -d --name "$name" --network none \
  --mount "type=volume,source=$name,target=/data/db,volume-nocopy" --tmpfs /data/configdb:size=16m \
  "$db_image" mongod --bind_ip 127.0.0.1 --setParameter diagnosticDataCollectionEnabled=false >/dev/null
wait_for_mongo() {
  for attempt in $(seq 1 30); do
    if docker run --rm --network "container:$name" --entrypoint node "$runner_image" -e 'const m = new (require("mongodb").MongoClient)("mongodb://127.0.0.1:27017",{serverSelectionTimeoutMS:2000}); m.db().command({ping:1}).finally(()=>m.close())' >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "Timed out waiting for the disk fixture MongoDB" >&2
  return 1
}
wait_for_mongo

# Use a client in its own filesystem to avoid unrelated mongosh log-write failures.
try_db() {
  docker run --rm -i --network "container:$name" --entrypoint node "$runner_image" --input-type=module - "$1" <<'JS'
import { MongoClient } from "mongodb";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
const action = process.argv[2];
const client = new MongoClient("mongodb://127.0.0.1:27017/lynky_disk_fixture?directConnection=true",
  { serverSelectionTimeoutMS: 2000, socketTimeoutMS: 5000 });
try {
  const db = client.db();
  const store = db.collection("canary");
  const sync = () => db.admin().command({ fsync: 1 });
  if (action === "seed") {
    await store.insertOne({ _id: "durable", value: 1 });
    await sync();
    console.log(JSON.stringify({ action, acknowledged: true }));
  } else if (action === "read") {
    const document = await store.findOne({ _id: "durable" });
    assert.deepEqual(document, { _id: "durable", value: 1 });
    console.log(JSON.stringify({ action, document }));
  } else if (action === "growth-check") {
    const documents = await store.countDocuments({ _id: /^growth-write-/ });
    console.log(JSON.stringify({ action, documents }));
  } else {
    const documents = Array.from({ length: action === "growth-write" ? 16 : 1 }, (_, index) => ({
      _id: action + "-" + index, value: randomBytes(256 * 1024),
    }));
    const inserted = await store.insertMany(documents);
    console.log(JSON.stringify({ action, acknowledged: inserted.acknowledged, inserted: inserted.insertedCount }));
    const checkpoint = await sync();
    console.log(JSON.stringify({ action, checkpointOk: checkpoint.ok }));
  }
} catch (error) {
  console.log(JSON.stringify({ action, error: error.name, code: error.code, message: error.message }));
  process.exitCode = 1;
} finally {
  await client.close();
}
JS
}

try_db seed
docker exec "$holder" sh -c 'test "$(stat -f -c %T /bounded)" = tmpfs'
if docker exec "$holder" sh -c 'dd if=/dev/zero of=/bounded/lynky-fixture-pressure bs=1M count=384'; then
  echo "Expected the fixture to hit ENOSPC"
  exit 1
fi
docker exec "$holder" df -k /bounded
try_db read || true
try_db growth-write || true
docker exec "$holder" rm /bounded/lynky-fixture-pressure
if [ "$(docker inspect -f '{{.State.Running}}' "$name")" = "false" ]; then
  echo "MongoDB exited under physical disk pressure. Restarting it on the same volume."
  docker start "$name" >/dev/null
  wait_for_mongo
fi
try_db read
try_db growth-check
try_db recovered
docker logs "$name" 2>&1 | grep -iE 'no space left|ENOSPC|fatal|storage.*panic' | tail -12 || true
