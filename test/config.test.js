const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const servers = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "servers.json"), "utf8"),
);

test("configurația conține servicii cu nume unice și tipuri valide", () => {
  assert.ok(servers.length > 0);
  assert.equal(new Set(servers.map((server) => server.name)).size, servers.length);

  for (const server of servers) {
    assert.ok(server.name);
    assert.ok(["http", "tcp", "dns", "smtp"].includes(server.type));
    assert.ok(Number(server.timeout) >= 1000);
  }
});

test("serviciile web critice folosesc endpointuri health cu validare JSON", () => {
  for (const name of ["Website", "Directus", "Promovare", "Reglementari"]) {
    const server = servers.find((item) => item.name === name);
    assert.ok(server, `${name} lipsește din configurație`);
    assert.match(server.url, /\/health$/);
    assert.deepEqual(server.expectJson, { status: "ok" });
  }
});

