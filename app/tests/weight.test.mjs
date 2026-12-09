import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { all, body, call, http, mcp, one, payload, tokens } from "./_env.mjs";
import { today } from "../dist/src/time.js";
import { reparse } from "../dist/src/ingest.js";

const writer = tokens.createToken("weight-coach", "write").token;
const reader = tokens.createToken("weight-reader", "read").token;

test("manual weight is readable, correctable, retry-safe and survives phone sync", async () => {
  const day = "2026-11-03";
  const args = { day, weight_kg: 76.4 };
  const first = await call(writer, "log_weight", args);
  assert.equal(first.isError, false, first.text);
  assert.deepEqual(first.data, args);
  assert.deepEqual((await call(writer, "log_weight", args)).data, args);
  assert.equal(one("SELECT COUNT(*) n FROM weight_days").n, 1);
  assert.equal((await call(reader, "get_freshness")).data.last_sync, null);
  assert.equal((await call(reader, "get_freshness")).data.latest_day.weight_kg, day);

  const synced = await http("POST", "/ingest", { token: writer, raw: body(payload(day, 2, () => ({ weight: 80 }))) });
  assert.equal(synced.status, 200, synced.text);
  let metrics = await call(reader, "get_metrics", { metrics: ["weight_kg"], from: day, to: "2026-11-04" });
  assert.deepEqual(metrics.data.series[0].days, [{ day, value: 76.4 }, { day: "2026-11-04", value: 80 }]);
  assert.equal((await call(reader, "get_freshness")).data.latest_day.weight_kg, "2026-11-04");

  const corrected = await call(writer, "log_weight", { day, weight_kg: 75.8 });
  assert.equal(corrected.data.weight_kg, 75.8);
  assert.equal(one("SELECT COUNT(*) n FROM weight_days").n, 1);
  const brief = await call(reader, "get_brief", { day });
  assert.equal(brief.data.body.weight_kg, 75.8);
  assert.equal(brief.data.body.logged_today, true);
  metrics = await call(reader, "get_metrics", { metrics: ["weight_kg"], from: day, to: day, every: "week" });
  assert.equal(metrics.data.series[0].weeks[0].value, 75.8);
  assert.equal(one("SELECT qty FROM metric_days WHERE metric='weight_kg' AND day=?", day).qty, 80);
  assert.ok(all("SELECT detail FROM calls WHERE tool='log_weight'").every(r => r.detail === null));
});

test("weight defaults to the owner's today and rejects invalid values, dates and read tokens", async () => {
  const result = await call(writer, "log_weight", { weight_kg: 72 });
  assert.equal(result.isError, false, result.text);
  assert.equal(result.data.day, today());
  const before = all("SELECT * FROM weight_days ORDER BY day");
  for (const args of [
    {}, { weight_kg: 0 }, { weight_kg: -1 }, { weight_kg: 1001 }, { weight_kg: "72" },
    { weight_kg: 72, day: "yesterday" }, { weight_kg: 72, day: "2026-02-30" },
    { weight_kg: 72, day: "2026-13-01" },
  ]) {
    const r = await mcp(writer, "tools/call", { name: "log_weight", arguments: args });
    assert.ok(r.msg.error || r.msg.result?.isError, JSON.stringify(args));
  }
  const denied = await mcp(reader, "tools/call", { name: "log_weight", arguments: { weight_kg: 72 } });
  assert.ok(denied.msg.error || denied.msg.result?.isError);
  assert.deepEqual(all("SELECT * FROM weight_days ORDER BY day"), before);
});

test("native weight sync, deletion and payload replay preserve a manual weigh-in", async () => {
  const day = "2026-11-10", uuid = randomUUID();
  await call(writer, "log_weight", { day, weight_kg: 74.2 });
  const batch = {
    schema: 1, batch_id: randomUUID(),
    client: { install_id: "weight-test", app_version: "0.1", os: "iOS 26", model: "Test" },
    upserts: [{ uuid, type: "HKQuantityTypeIdentifierBodyMass", kind: "quantity", value: 81, unit: "kg",
      start: `${day}T08:00:00+05:30`, end: `${day}T08:00:00+05:30`,
      source: { name: "Native Health", bundle_id: "com.apple.health" } }],
    deletions: [], daily_stats: [],
  };
  const synced = await http("POST", "/v2/samples", { token: writer, json: batch });
  assert.equal(synced.status, 200, synced.text);
  assert.equal(synced.json.counts.inserted, 1);
  const id = one("SELECT payload_id FROM hk_batches WHERE batch_id=?", batch.batch_id).payload_id;
  reparse(id);
  assert.equal((await call(reader, "get_brief", { day })).data.body.weight_kg, 74.2);
  const deleted = await http("POST", "/v2/samples", { token: writer, json: {
    ...batch, batch_id: randomUUID(), upserts: [], deletions: [{ uuid, type: "HKQuantityTypeIdentifierBodyMass" }],
  } });
  assert.equal(deleted.status, 200, deleted.text);
  assert.equal(deleted.json.counts.deleted, 1);
  const metric = await call(reader, "get_metrics", { metrics: ["weight_kg"], from: day, to: day });
  assert.deepEqual(metric.data.series[0].days, [{ day, value: 74.2 }]);
});
