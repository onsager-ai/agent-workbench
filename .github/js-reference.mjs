import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function referenceRoot() {
  const root = process.env.DUHEM_AWB_JS_REFERENCE;
  assert.ok(root && path.isAbsolute(root), "DUHEM_AWB_JS_REFERENCE must point to the pinned CI checkout");
  return root;
}

export function referenceModule(file) {
  return import(pathToFileURL(path.join(referenceRoot(), file)).href);
}

// Only these three entries had no implementation in the native hook.
export const retiredIds = new Set(["node-runtime", "ostrom-checkpoint", "pr-watch-status"]);
