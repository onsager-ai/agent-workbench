import assert from "node:assert/strict";
import test from "node:test";
import {
  WB_MSG_A2A_EXTENSION,
  decodeA2AMessage,
  decodeWbMsg,
  encodeA2AMessage,
  encodeWbMsg,
} from "./helpers/wb-msg-a2a-codec.mjs";

// Synthetic contract coverage only. Ten provenance-verified linked exchanges remain pending.
const requestFooter = { kind: "request", from: "synthetic-env/synthetic-thread", id: "request:1", re: "none", sent: "2030-01-02T03:04Z" };
const replyFooter = { kind: "result", from: "synthetic-env/synthetic-thread", id: "request:2", re: "request:1" };
const caller = { messageId: "a2a-message-1", role: "ROLE_USER", contextId: "trusted-context", taskId: "trusted-task" };

test("WB_MSG request and reply round-trip with caller-owned A2A identity and reply linkage", () => {
  const request = decodeWbMsg("Request body\n\n-- WB_MSG from=synthetic-env/synthetic-thread kind=request sent=2030-01-02T03:04Z id=request:1 re=none", { mode: "footer" });
  const requestA2A = encodeA2AMessage(request, caller);
  assert.deepEqual(requestA2A, {
    ...caller,
    parts: [{ text: "Request body" }],
    extensions: [WB_MSG_A2A_EXTENSION],
    metadata: { [WB_MSG_A2A_EXTENSION]: requestFooter },
  });
  const requestBack = decodeA2AMessage(requestA2A);
  assert.equal(encodeWbMsg(requestBack), "Request body\n\n-- WB_MSG kind=request from=synthetic-env/synthetic-thread sent=2030-01-02T03:04Z id=request:1 re=none");

  const reply = decodeWbMsg("Reply body\n\n-- WB_MSG kind=result from=synthetic-env/synthetic-thread id=request:2 re=request:1", { mode: "footer" });
  const replyA2A = encodeA2AMessage(reply, { messageId: "a2a-message-2", role: "ROLE_AGENT" });
  assert.equal(replyA2A.metadata[WB_MSG_A2A_EXTENSION].re, requestFooter.id);
  assert.equal(Object.hasOwn(replyA2A, "referenceTaskIds"), false);
  assert.equal(decodeA2AMessage(replyA2A).footer.re, requestFooter.id);
  assert.equal(Object.hasOwn(decodeA2AMessage(replyA2A).footer, "sent"), false);
});

test("plain-text mode preserves footer-looking text and normalizes CRLF", () => {
  const text = "Literal line\r\n-- WB_MSG kind=not-a-footer";
  const decoded = decodeWbMsg(text, { mode: "plain-text" });
  assert.deepEqual(decoded, { body: "Literal line\n-- WB_MSG kind=not-a-footer", footer: null });
  assert.equal(decodeWbMsg("line\n", { mode: "plain-text" }).body, "line\n");
  assert.deepEqual(encodeA2AMessage(decoded, { messageId: "plain-1", role: "ROLE_USER" }).parts, [{ text: decoded.body }]);
});

test("footer mode accepts the documented final footer and reports malformed final footers", () => {
  assert.deepEqual(decodeWbMsg("Body\r\n\r\n-- WB_MSG from=env/thread kind=request id=x:1 re=none", { mode: "footer" }), {
    body: "Body", footer: { from: "env/thread", kind: "request", id: "x:1", re: "none" },
  });
  assert.deepEqual(decodeWbMsg("Body\n\n-- WB_MSG from=env/thread kind=request id=x:1 re=none\n", { mode: "footer" }), {
    body: "Body", footer: { from: "env/thread", kind: "request", id: "x:1", re: "none" },
  });
  const invalid = [
    ["Body", /final WB_MSG footer/],
    ["Body\n-- WB_MSG kind=request id=x:1 re=none", /missing WB_MSG footer field: from/],
    ["Body\n-- WB_MSG kind=request from=env/thread id=x:1", /missing WB_MSG footer field: re/],
    ["Body\n-- WB_MSG kind=request from=env/thread from=other id=x:1 re=none", /duplicate WB_MSG footer field: from/],
    ["Body\n-- WB_MSG kind=request from=env/thread id=x:1 re=none extra=value", /unknown WB_MSG footer field: extra/],
    ["Body\n-- WB_MSG kind=request from=env/thread id=x:1 re=none\nMore", /malformed WB_MSG footer/],
  ];
  for (const [input, diagnostic] of invalid) assert.throws(() => decodeWbMsg(input, { mode: "footer" }), diagnostic);
  assert.throws(() => decodeWbMsg("Body", { mode: "guess" }), /mode must be/);
});

test("A2A decoding reads only the matching extension metadata and preserves optional sent", () => {
  const message = encodeA2AMessage({ body: "Body", footer: requestFooter }, caller);
  message.metadata.unrelated = { id: "wrong-id" };
  assert.deepEqual(decodeA2AMessage(message), { body: "Body", footer: requestFooter });
  const withoutExtension = { messageId: "a2a-plain", role: "ROLE_AGENT", parts: [{ text: "plain" }], metadata: { unrelated: { kind: "alert" } } };
  assert.deepEqual(decodeA2AMessage(withoutExtension), { body: "plain", footer: null, message: withoutExtension });
  assert.throws(() => encodeWbMsg(decodeA2AMessage(withoutExtension)), /no WB_MSG extension/);
  const nonTextA2A = { ...withoutExtension, parts: [{ data: { raw: "kept" } }, { text: "also readable" }] };
  assert.deepEqual(decodeA2AMessage(nonTextA2A), { body: null, footer: null, message: nonTextA2A });
  assert.throws(() => decodeA2AMessage({ ...message, metadata: {} }), /missing its matching metadata/);
  assert.throws(() => decodeA2AMessage({ ...message, metadata: { [WB_MSG_A2A_EXTENSION]: { ...requestFooter, id: undefined } } }), /invalid A2A WB_MSG metadata value for id/);
});

test("A2A identity and role are explicit inputs; footer claims do not become lifecycle fields", () => {
  const decoded = { body: "Body", footer: { ...requestFooter, from: "untrusted-claimed-sender/other", re: "claimed-message" } };
  const message = encodeA2AMessage(decoded, { messageId: "caller-id", role: "ROLE_AGENT", taskId: "lifecycle-task" });
  assert.equal(message.messageId, "caller-id");
  assert.equal(message.role, "ROLE_AGENT");
  assert.equal(message.taskId, "lifecycle-task");
  assert.equal(message.metadata[WB_MSG_A2A_EXTENSION].from, "untrusted-claimed-sender/other");
  assert.equal(message.metadata[WB_MSG_A2A_EXTENSION].re, "claimed-message");
  assert.equal(Object.hasOwn(message, "referenceTaskIds"), false);
  assert.throws(() => encodeA2AMessage(decoded, { messageId: "caller-id", role: "request" }), /role must be supplied/);
});
