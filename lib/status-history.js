const fs = require("node:fs");
const path = require("node:path");

const DAY_MS = 24 * 60 * 60 * 1000;

function dayKey(value) {
  return new Date(value).toISOString().slice(0, 10);
}

function validDate(value, fallback) {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : fallback;
}

class StatusHistoryStore {
  constructor({ directory, retentionDays = 90, serviceNames = [] }) {
    this.directory = directory;
    this.retentionDays = retentionDays;
    this.serviceNames = [...serviceNames];
    this.lastCleanupDay = "";
  }

  async record(checkedAt, results) {
    const timestamp = validDate(checkedAt, new Date()).toISOString();
    const statuses = {};

    for (const item of results) {
      statuses[item.name] = item.online === true;
    }

    await fs.promises.mkdir(this.directory, { recursive: true });
    const file = path.join(this.directory, `${dayKey(timestamp)}.jsonl`);
    await fs.promises.appendFile(file, `${JSON.stringify({ t: timestamp, s: statuses })}\n`, "utf8");

    const currentDay = dayKey(timestamp);
    if (this.lastCleanupDay !== currentDay) {
      this.lastCleanupDay = currentDay;
      await this.cleanup(timestamp);
    }
  }

  async cleanup(referenceTime = new Date()) {
    await fs.promises.mkdir(this.directory, { recursive: true });
    const cutoff = new Date(validDate(referenceTime, new Date()).getTime() - this.retentionDays * DAY_MS);
    const cutoffDay = dayKey(cutoff);
    const files = await fs.promises.readdir(this.directory);

    await Promise.all(
      files
        .filter((file) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file))
        .filter((file) => file.slice(0, 10) < cutoffDay)
        .map((file) => fs.promises.rm(path.join(this.directory, file), { force: true })),
    );
  }

  async query({ from, to, maxBuckets = 1600 }) {
    const end = validDate(to, new Date());
    const start = validDate(from, new Date(end.getTime() - DAY_MS));
    const fromMs = Math.min(start.getTime(), end.getTime());
    const toMs = Math.max(start.getTime(), end.getTime());
    const fromDay = dayKey(fromMs);
    const toDay = dayKey(toMs);
    let files = [];

    try {
      files = (await fs.promises.readdir(this.directory))
        .filter((file) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file))
        .filter((file) => file.slice(0, 10) >= fromDay && file.slice(0, 10) <= toDay)
        .sort();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    const entries = [];
    for (const file of files) {
      const content = await fs.promises.readFile(path.join(this.directory, file), "utf8");
      for (const line of content.split(/\r?\n/)) {
        if (!line) continue;
        try {
          const entry = JSON.parse(line);
          const time = Date.parse(entry.t);
          if (time >= fromMs && time <= toMs && entry.s && typeof entry.s === "object") {
            entries.push({ t: new Date(time).toISOString(), s: entry.s });
          }
        } catch {
          // O linie incompletă nu trebuie să invalideze restul istoricului.
        }
      }
    }

    entries.sort((left, right) => Date.parse(left.t) - Date.parse(right.t));
    const rawSamples = entries.length;
    const bucketLimit = Math.max(100, Math.min(Number(maxBuckets) || 1600, 4000));
    let points = entries;
    let aggregated = false;

    if (entries.length > bucketLimit && toMs > fromMs) {
      aggregated = true;
      const bucketWidth = (toMs - fromMs) / bucketLimit;
      const buckets = new Map();

      for (const entry of entries) {
        const index = Math.min(bucketLimit - 1, Math.floor((Date.parse(entry.t) - fromMs) / bucketWidth));
        const bucket = buckets.get(index) || {
          t: new Date(fromMs + (index + 0.5) * bucketWidth).toISOString(),
          s: {},
        };

        for (const [name, online] of Object.entries(entry.s)) {
          bucket.s[name] = bucket.s[name] === false ? false : online === true;
        }
        buckets.set(index, bucket);
      }

      points = [...buckets.entries()].sort(([left], [right]) => left - right).map(([, entry]) => entry);
    }

    const discoveredNames = new Set(this.serviceNames);
    for (const entry of entries) {
      for (const name of Object.keys(entry.s)) discoveredNames.add(name);
    }

    return {
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      retentionDays: this.retentionDays,
      services: [...discoveredNames],
      rawSamples,
      aggregated,
      points,
    };
  }
}

module.exports = { StatusHistoryStore, DAY_MS };

