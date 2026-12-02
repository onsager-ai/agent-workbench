export const WB_MSG_A2A_EXTENSION = "https://github.com/onsager-ai/agent-workbench/blob/main/docs/v0.3-wb-msg-a2a.md#workbench-message-extension-v1";

const requiredFooterFields = ["kind", "from", "id", "re"];
const validToken = (value) => typeof value === "string" && value.length > 0 && !/[\s\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value);
const canonicalizeText = (text) => text.replaceAll("\r\n", "\n");

function copyFooter(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const keys = Object.keys(value);
  for (const key of keys) {
    if (![...requiredFooterFields, "sent"].includes(key)) throw new Error(`unknown ${label} field: ${key}`);
    if (!validToken(value[key])) throw new Error(`invalid ${label} value for ${key}`);
  }
  for (const key of requiredFooterFields) {
    if (!Object.hasOwn(value, key)) throw new Error(`missing ${label} field: ${key}`);
  }
  const footer = {};
  for (const key of requiredFooterFields) footer[key] = value[key];
  if (Object.hasOwn(value, "sent")) footer.sent = value.sent;
  return footer;
}

function parseFooter(line) {
  if (!line.startsWith("-- WB_MSG")) throw new Error("WB_MSG footer mode requires a final WB_MSG footer");
  const words = line.split(" ");
  if (words[0] !== "--" || words[1] !== "WB_MSG") throw new Error("malformed WB_MSG footer prefix");
  const footer = {};
  for (const word of words.slice(2)) {
    const separator = word.indexOf("=");
    if (separator < 1) throw new Error(`malformed WB_MSG footer field: ${word || "empty field"}`);
    const key = word.slice(0, separator);
    const value = word.slice(separator + 1);
    if (![...requiredFooterFields, "sent"].includes(key)) throw new Error(`unknown WB_MSG footer field: ${key}`);
    if (Object.hasOwn(footer, key)) throw new Error(`duplicate WB_MSG footer field: ${key}`);
    if (!validToken(value)) throw new Error(`invalid WB_MSG footer value for ${key}`);
    footer[key] = value;
  }
  for (const key of requiredFooterFields) {
    if (!Object.hasOwn(footer, key)) throw new Error(`missing WB_MSG footer field: ${key}`);
  }
  return footer;
}

export function decodeWbMsg(input, { mode } = {}) {
  if (typeof input !== "string") throw new TypeError("WB_MSG input must be a string");
  if (mode !== "plain-text" && mode !== "footer") throw new Error('mode must be "plain-text" or "footer"');
  const text = canonicalizeText(input);
  if (mode === "plain-text") return { body: text, footer: null };
  const footerText = text.replace(/\n$/u, "");

  const separator = footerText.lastIndexOf("\n\n");
  const singleLineSeparator = separator < 0 ? footerText.lastIndexOf("\n") : -1;
  const footerStart = separator >= 0 ? separator + 2 : singleLineSeparator >= 0 ? singleLineSeparator + 1 : 0;
  const footerLine = footerText.slice(footerStart);
  const footer = parseFooter(footerLine);
  return { body: footerText.slice(0, footerStart === 0 ? 0 : footerStart - (separator >= 0 ? 2 : 1)), footer };
}

export function encodeA2AMessage(decoded, {
  messageId, role, contextId, taskId, referenceTaskIds,
} = {}) {
  if (!decoded || typeof decoded.body !== "string") throw new TypeError("decoded WB_MSG must include a string body");
  if (!validToken(messageId)) throw new Error("messageId must be supplied by the caller as a nonblank token");
  if (role !== "ROLE_USER" && role !== "ROLE_AGENT") throw new Error("role must be supplied as ROLE_USER or ROLE_AGENT");
  for (const [name, value] of [["contextId", contextId], ["taskId", taskId]]) {
    if (value !== undefined && !validToken(value)) throw new Error(`${name} must be a valid caller-supplied token`);
  }
  if (referenceTaskIds !== undefined && (!Array.isArray(referenceTaskIds) || referenceTaskIds.some((id) => !validToken(id)))) {
    throw new Error("referenceTaskIds must contain valid caller-supplied tokens");
  }
  const message = { messageId, role, parts: [{ text: canonicalizeText(decoded.body) }] };
  if (contextId !== undefined) message.contextId = contextId;
  if (taskId !== undefined) message.taskId = taskId;
  if (referenceTaskIds !== undefined) message.referenceTaskIds = [...referenceTaskIds];
  if (decoded.footer !== null) {
    const footer = copyFooter(decoded.footer, "WB_MSG footer");
    message.extensions = [WB_MSG_A2A_EXTENSION];
    message.metadata = { [WB_MSG_A2A_EXTENSION]: footer };
  }
  return message;
}

export function decodeA2AMessage(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) throw new TypeError("A2A Message must be an object");
  const hasExtension = Array.isArray(message.extensions) && message.extensions.includes(WB_MSG_A2A_EXTENSION);
  if (!hasExtension) {
    const body = Array.isArray(message.parts) && message.parts.length === 1 && typeof message.parts[0]?.text === "string"
      ? canonicalizeText(message.parts[0].text)
      : null;
    return { body, footer: null, message };
  }
  if (!Array.isArray(message.parts) || message.parts.length !== 1 || typeof message.parts[0]?.text !== "string") {
    throw new Error("A2A WB_MSG extension requires exactly one text part");
  }
  const body = canonicalizeText(message.parts[0].text);
  if (!message.metadata || !Object.hasOwn(message.metadata, WB_MSG_A2A_EXTENSION)) {
    throw new Error("A2A WB_MSG extension is missing its matching metadata entry");
  }
  return { body, footer: copyFooter(message.metadata[WB_MSG_A2A_EXTENSION], "A2A WB_MSG metadata") };
}

export function encodeWbMsg(decoded) {
  if (!decoded || typeof decoded.body !== "string" || !decoded.footer) {
    throw new Error("A2A Message has no WB_MSG extension and cannot be encoded as WB_MSG");
  }
  const footer = copyFooter(decoded.footer, "WB_MSG footer");
  const fields = ["kind", "from", ...(Object.hasOwn(footer, "sent") ? ["sent"] : []), "id", "re"];
  const line = `-- WB_MSG ${fields.map((key) => `${key}=${footer[key]}`).join(" ")}`;
  return decoded.body ? `${decoded.body}\n\n${line}` : line;
}
