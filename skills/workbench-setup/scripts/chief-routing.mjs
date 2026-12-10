const controlCharacters = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

// The version 2 routing map also holds existing Worker tier lists.
export const isChiefRoutingEntry = (key, value) =>
  (key === "chief" || key === "failover") && !Array.isArray(value);

const routingId = /^[A-Za-z0-9_:][A-Za-z0-9_:.-]{0,255}$/;
const exactKeys = (value, ...keys) => value !== null && typeof value === "object" &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const routingAddress = (address) => exactKeys(address, "environment", "thread") &&
  [address.environment, address.thread].every((id) => typeof id === "string" && routingId.test(id));

export function validateChiefRouting(routing) {
  const chief = Object.hasOwn(routing ?? {}, "chief") && !Array.isArray(routing.chief);
  const failover = Object.hasOwn(routing ?? {}, "failover") && !Array.isArray(routing.failover);
  if (!chief && !failover) return;
  const senders = routing.chief?.allowed_senders;
  if (!chief || !exactKeys(routing.chief, "allowed_senders") || !Array.isArray(senders) || senders.length > 32 ||
      !senders.every(routingAddress) ||
      new Set(senders.map(({ environment, thread }) => `${environment}/${thread}`)).size !== senders.length) {
    throw new Error("routing.chief.allowed_senders must list at most 32 distinct exact environment and thread pairs (IDs up to 256 characters)");
  }
  if (failover && (!exactKeys(routing.failover, "audit") || typeof routing.failover.audit !== "boolean")) {
    throw new Error("routing.failover.audit must be a boolean");
  }
  return { senders, audit: failover && routing.failover.audit };
}

export const failoverPrefix = "AWB Chief failover: ";
export const validFailoverReason = (reason) => typeof reason === "string" && reason === reason.trim() &&
  Boolean(reason) && Array.from(reason).length <= 300 && !controlCharacters.test(reason);

export function chiefFailoverReason(message) {
  if (typeof message !== "string" || !message.startsWith(failoverPrefix)) return;
  const lineEnd = message.indexOf("\n");
  if (lineEnd < 0) return;
  const reason = message.slice(failoverPrefix.length, lineEnd);
  if (validFailoverReason(reason)) return reason;
}
