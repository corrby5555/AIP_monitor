const assert = require("assert").strict;
const fs = require("fs");
const os = require("os");
const path = require("path");
const { StatusHistoryStore, DAY_MS } = require("../lib/status-history");

async function testRecordingAndAggregation() {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "aip-monitor-history-"));
  try {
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
    console.log("✔ păstrează fiecare verificare și agregă roșu dacă intervalul conține o cădere");
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

async function testRetentionCleanup() {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "aip-monitor-retention-"));
  try {
    const store = new StatusHistoryStore({ directory, retentionDays: 90 });
    const reference = new Date("2026-08-22T12:00:00.000Z");
    const oldDate = new Date(reference.getTime() - 100 * DAY_MS);

    await fs.promises.writeFile(path.join(directory, `${oldDate.toISOString().slice(0, 10)}.jsonl`), "{}\n");
    await fs.promises.writeFile(path.join(directory, "2026-08-22.jsonl"), "{}\n");
    await store.cleanup(reference);

    const files = await fs.promises.readdir(directory);
    assert.deepEqual(files, ["2026-08-22.jsonl"]);
    console.log("✔ șterge fișierele zilnice mai vechi decât retenția");
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

(async () => {
  await testRecordingAndAggregation();
  await testRetentionCleanup();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
