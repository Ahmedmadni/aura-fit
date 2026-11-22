import assert from "node:assert/strict";
import { test } from "node:test";
import { DevTools } from "./android-devtools.mjs";

class Socket extends EventTarget {
  readyState = 0;
  reply = true;
  failSend = false;
  send(data) {
    if (this.failSend) throw new Error("send failed");
    const command = JSON.parse(data);
    if (this.reply) queueMicrotask(() => this.respond({
      id: command.id, result: command.method === "Runtime.evaluate"
        ? { result: { value: 42 } } : {},
    }));
  }
  respond(data) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
}

function setup() {
  const socket = new Socket();
  const client = new DevTools("ws://localhost/test", {
    socketFactory: () => socket, connectTimeoutMs: 30, commandTimeoutMs: 30,
  });
  return { socket, client };
}
async function connected() {
  const pair = setup();
  const opening = pair.client.open();
  pair.socket.open();
  await opening;
  return pair;
}

test("DevTools initializes domains and returns real evaluate result", async () => {
  const { client } = await connected();
  assert.equal(await client.js("6 * 7"), 42);
  assert.equal(client.pending.size, 0);
  client.close();
});
test("connection that never opens times out and closes its socket", async () => {
  const { socket, client } = setup();
  await assert.rejects(client.open(), /connection timed out/);
  assert.equal(socket.readyState, 3);
});
test("closing during handshake rejects without waiting for command timeout", async () => {
  const { socket, client } = setup();
  const opening = client.open();
  socket.close();
  await assert.rejects(opening, /closed before connecting/);
});
test("unanswered command times out, removes pending state and ignores late reply", async () => {
  const { socket, client } = await connected();
  socket.reply = false;
  const request = client.call("Runtime.evaluate");
  const id = client.nextId;
  await assert.rejects(request, /command timed out: Runtime.evaluate/);
  socket.respond({ id, result: { result: { value: 99 } } });
  assert.equal(client.pending.size, 0);
  client.close();
});
test("disconnect rejects all in-flight commands and refuses further sends", async () => {
  const { socket, client } = await connected();
  socket.reply = false;
  const a = client.call("Page.navigate");
  const b = client.call("Runtime.evaluate");
  socket.close();
  await assert.rejects(a, /connection closed/);
  await assert.rejects(b, /connection closed/);
  assert.equal(client.pending.size, 0);
  await assert.rejects(client.call("Page.enable"), /not connected/);
});
test("explicit cleanup rejects pending commands", async () => {
  const { socket, client } = await connected();
  socket.reply = false;
  const request = client.call("Runtime.evaluate");
  client.close();
  await assert.rejects(request, /client closed/);
  assert.equal(client.pending.size, 0);
});
test("synchronous send failure removes command and timer", async () => {
  const { socket, client } = await connected();
  socket.failSend = true;
  await assert.rejects(client.call("Runtime.evaluate"), /send failed/);
  assert.equal(client.pending.size, 0);
  client.close();
});
test("protocol errors reject their own command without failing a sibling", async () => {
  const { socket, client } = await connected();
  socket.reply = false;
  const failed = client.call("Bad.command");
  const failedId = client.nextId;
  const good = client.call("Page.enable");
  socket.respond({ id: failedId, error: { message: "Unknown command" } });
  socket.respond({ id: client.nextId, result: { enabled: true } });
  await assert.rejects(failed, /Unknown command/);
  assert.deepEqual(await good, { enabled: true });
  assert.equal(client.pending.size, 0);
  client.close();
});
test("JavaScript exceptions stay visible to emulator assertions", async () => {
  const { socket, client } = await connected();
  socket.reply = false;
  const failed = client.js("throw new Error('bad')");
  socket.respond({ id: client.nextId, result: { exceptionDetails: { text: "bad" } } });
  await assert.rejects(failed, /Android WebView JS exception:.*bad/);
  client.close();
});