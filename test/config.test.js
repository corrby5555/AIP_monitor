const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const { recipientList } = require("../lib/recipients");

const servers = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "servers.json"), "utf8"),
);

function testConfiguration() {
  assert.ok(servers.length > 0);
  assert.equal(new Set(servers.map((server) => server.name)).size, servers.length);

  for (const server of servers) {
    assert.ok(server.name);
    assert.ok(["http", "tcp", "dns", "smtp"].includes(server.type));
    assert.ok(Number(server.timeout) >= 1000);
  }
  console.log("✔ configurația conține servicii cu nume unice și tipuri valide");
}

function testHealthEndpoints() {
  for (const name of ["Website", "Directus", "Promovare", "Reglementari"]) {
    const server = servers.find((item) => item.name === name);
    assert.ok(server, `${name} lipsește din configurație`);
    assert.match(server.url, /\/health$/);
    assert.deepEqual(server.expectJson, { status: "ok" });
  }
  console.log("✔ serviciile web critice folosesc endpointuri health cu validare JSON");
}

function testRecipientLists() {
  assert.deepEqual(recipientList("eu@example.ro, coleg@example.ro"), ["eu@example.ro", "coleg@example.ro"]);
  assert.deepEqual(recipientList("12345; 67890\n12345"), ["12345", "67890"]);
  console.log("✔ listele de destinatari email și Telegram acceptă mai multe valori");
}

testConfiguration();
testHealthEndpoints();
testRecipientLists();
