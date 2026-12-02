import assert from "node:assert/strict";
import test from "node:test";
import {
  WB_MSG_A2A_EXTENSION,
  decodeA2AMessage,
  decodeWbMsg,
  encodeA2AMessage,
  encodeWbMsg,
} from "./helpers/wb-msg-a2a-codec.mjs";

// Standalone synthetic contract cases.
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
    ["Body\n-- WB_MSG kind=request from=env/thread id=x:1 re=none\nMore", /final WB_MSG footer/],
  ];
  for (const [input, diagnostic] of invalid) assert.throws(() => decodeWbMsg(input, { mode: "footer" }), diagnostic);
  assert.throws(() => decodeWbMsg("Body", { mode: "guess" }), /mode must be/);
});

test("footer mode isolates the final footer before removing its adjacent delimiter", () => {
  const footerLine = "-- WB_MSG kind=request from=env/thread id=x:1 re=none";
  assert.deepEqual(decodeWbMsg(`First paragraph.\n\nSecond paragraph.\n${footerLine}`, { mode: "footer" }), {
    body: "First paragraph.\n\nSecond paragraph.",
    footer: { kind: "request", from: "env/thread", id: "x:1", re: "none" },
  });
  assert.throws(() => decodeWbMsg(`Body\n\n${footerLine}\nTrailing text`, { mode: "footer" }), /final WB_MSG footer/);
  assert.deepEqual(decodeWbMsg(`Literal -- WB_MSG line\n-- WB_MSG kind=not-a-footer\n\n${footerLine}`, { mode: "footer" }), {
    body: "Literal -- WB_MSG line\n-- WB_MSG kind=not-a-footer",
    footer: { kind: "request", from: "env/thread", id: "x:1", re: "none" },
  });
  assert.throws(() => decodeWbMsg("Message with no footer", { mode: "footer" }), /final WB_MSG footer/);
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

// Structures observed in ten verified exchanges. All fixture values are synthetic.
const linkedExchanges = [
  { kind: "blocked", sentPrecision: "second", multilineOriginal: true, multilineReply: false },
  { kind: "decision-request", sentPrecision: "minute", multilineOriginal: false, multilineReply: true },
  { kind: "decision-request", sentPrecision: "minute", multilineOriginal: false, multilineReply: true },
  { kind: "blocked", sentPrecision: "minute", multilineOriginal: false, multilineReply: true, previousReply: 3 },
  { kind: "blocked", sentPrecision: "second", multilineOriginal: true, multilineReply: true },
  { kind: "alert", sentPrecision: "second", multilineOriginal: true, multilineReply: true, previousReply: 5 },
  { kind: "decision-request", sentPrecision: "second", multilineOriginal: true, multilineReply: true },
  { kind: "blocked", sentPrecision: "second", multilineOriginal: true, multilineReply: true, previousReply: 7 },
  { kind: "blocked", sentPrecision: "second", multilineOriginal: true, multilineReply: true },
  { kind: "decision-request", sentPrecision: "second", multilineOriginal: true, multilineReply: false, previousReply: 9 },
];

for (const [index, exchange] of linkedExchanges.entries()) {
  const number = index + 1;
  test(`Verified linked exchange ${number} preserves both synthetic endpoints`, () => {
    const original = {
      body: `Synthetic original ${number}${exchange.multilineOriginal ? "\n\nSynthetic original detail." : ""}`,
      footer: {
        from: "synthetic-env/original-thread-00000001",
        kind: exchange.kind,
        sent: exchange.sentPrecision === "second" ? "2037-08-09T10:11:12Z" : "2037-08-09T10:11Z",
        id: `00000001:${number}`,
        re: exchange.previousReply ? `00000002:${exchange.previousReply}` : `00000003:${number}`,
      },
    };
    const reply = {
      body: `Synthetic reply ${number}${exchange.multilineReply ? "\n\nSynthetic reply detail." : ""}`,
      footer: {
        from: "synthetic-env/reply-thread-00000002",
        kind: "decision",
        sent: "2037-08-09T10:12Z",
        id: `00000002:${number}`,
        re: original.footer.id,
      },
    };

    const endpoints = [
      { expected: original, messageId: `a2a-original-${number}`, role: "ROLE_USER" },
      { expected: reply, messageId: `a2a-reply-${number}`, role: "ROLE_AGENT" },
    ];
    const [originalBack, replyBack] = endpoints.map(({ expected, messageId, role }) => {
      const fields = Object.entries(expected.footer).map(([key, value]) => `${key}=${value}`);
      const input = `${expected.body}\n\n-- WB_MSG ${fields.join(" ")}`;
      const decoded = decodeWbMsg(input, { mode: "footer" });
      assert.deepEqual(decoded, expected);
      const back = decodeA2AMessage(encodeA2AMessage(decoded, { messageId, role }));
      assert.deepEqual(back, expected);
      const canonical = decodeWbMsg(encodeWbMsg(back), { mode: "footer" });
      assert.deepEqual(canonical, expected);
      return canonical;
    });
    assert.equal(replyBack.footer.re, originalBack.footer.id);
  });
}
