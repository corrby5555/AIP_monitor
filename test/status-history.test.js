const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { StatusHistoryStore, DAY_MS } = require("../lib/status-history");

test("păstrează fiecare verificare și agregă roșu dacă intervalul conține o cădere", async (context) => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "aip-monitor-history-"));
  context.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const store = new StatusHistoryStore({ directory, retentionDays: 90, serviceNames: ["Website"] });
  const base = Date.parse("2026-08-22T10:00:00.000Z");

  for (let index = 0; index < 120; index += 1) {
    await store.record(new Date(base + index * 30_000), [
      { name: "Website", online: index !== 50 },
    ]);
  }

  const raw = await store.query({
    from: new Date(base),
    to: new Date(base + 120 * 30_000),
    maxBuckets: 200,
  });
  assert.equal(raw.rawSamples, 120);
  assert.equal(raw.aggregated, false);
  assert.equal(raw.points.length, 120);

  const aggregated = await store.query({
    from: new Date(base),
    to: new Date(base + 120 * 30_000),
    maxBuckets: 100,
  });
  assert.equal(aggregated.aggregated, true);
  assert.ok(aggregated.points.some((point) => point.s.Website === false));
});

test("șterge fișierele zilnice mai vechi decât retenția", async (context) => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "aip-monitor-retention-"));
  context.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const store = new StatusHistoryStore({ directory, retentionDays: 90 });
  const reference = new Date("2026-08-22T12:00:00.000Z");
  const oldDate = new Date(reference.getTime() - 100 * DAY_MS);

  await fs.promises.writeFile(path.join(directory, `${oldDate.toISOString().slice(0, 10)}.jsonl`), "{}\n");
  await fs.promises.writeFile(path.join(directory, "2026-08-22.jsonl"), "{}\n");
  await store.cleanup(reference);

  const files = await fs.promises.readdir(directory);
  assert.deepEqual(files, ["2026-08-22.jsonl"]);
});

