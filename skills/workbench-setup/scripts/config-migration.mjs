import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Document } from "../vendor/yaml/index.js";
import { Conflict, inspect, operatorConfigPath, present, readOperatorConfig, warnLegacyConfig } from "./cli.mjs";
import { checkDecisionKey, decisionKeyPath, inspectConfigFile, migrationMarker, parseConfig, readUserConfig } from "./config-source.mjs";
import { readLegacyDecisionConfig } from "./decide.mjs";
import { validateLayer } from "./shared-config.mjs";
import { atomic, readWorkerRuleSource } from "./workbench.mjs";

function importSettings(document, current, incoming, file, source, prefix = []) {
  let additions = 0;
  for (const [key, value] of Object.entries(incoming)) {
    const parts = [...prefix, key];
    if (!Object.hasOwn(current, key)) {
      document.setIn(parts, value);
      additions++;
    } else if (isDeepStrictEqual(current[key], value)) {
      continue;
    } else if (mapping(current[key]) && mapping(value)) {
      additions += importSettings(document, current[key], value, file, source, parts);
    } else {
      throw new Conflict(`${file} and ${source}: conflicting setting ${parts.join(".")}; resolve the conflict and retry`);
    }
  }
  return additions;
}

function mapping(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The setup lock serializes install and update for this home. A key left by a
// failed publication can be used by the next attempt after it checks the bytes.
export function planConfigMigration({ home, directory, override, observe }) {
  const marker = migrationMarker(home);
  observe?.(marker);
  inspect(marker, home);
  const configFile = path.join(directory, "config.yml");
  observe?.(configFile);
  const completed = present(marker);
  const operator = operatorConfigPath(home);
  const legacyDecide = path.join(home, ".config", "agent-workbench", "decide.json");
  const candidates = completed ? [] : [override, operator, legacyDecide];
  for (const file of candidates) observe?.(file);
  const sources = candidates.filter(present);
  const user = readUserConfig(directory, home);
  const current = user?.data ?? {};
  const keyFile = decisionKeyPath(directory, current.decide);
  if (current.decide || sources.includes(legacyDecide)) observe?.(keyFile, { followLink: true });
  if (user) validateLayer(user, "user");
  const document = user?.document ?? new Document({ version: 3 });
  let additions = 0;
  let key;
  if (sources.includes(override)) {
    inspectConfigFile(override, home);
    warnLegacyConfig(override);
    const { config } = readWorkerRuleSource(override);
    const { version, ...settings } = config;
    if (version !== undefined && version !== 2) throw new Conflict(`${override}: version must be 2`);
    // Validate the legacy file on its own before filling gaps in the new file.
    const legacy = parseConfig(override, new Document({ version: 3, ...settings }).toString());
    validateLayer(legacy, "user");
    if (legacy.data.personal_skill || legacy.data.decide) throw new Conflict(`${override}: only Worker settings can be imported`);
    additions += importSettings(document, current, settings, configFile, override);
  }
  if (sources.includes(operator)) {
    const { personalSkill } = readOperatorConfig(home);
    if (personalSkill) additions += importSettings(document, current, { personal_skill: personalSkill }, configFile, operator);
  }
  if (sources.includes(legacyDecide)) {
    const { apiKey, ...decide } = readLegacyDecisionConfig(legacyDecide, home);
    if (!current.decide) decide.api_key_file = "decide.key";
    additions += importSettings(document, current, { decide }, configFile, legacyDecide);
    if (current.decide || present(keyFile)) {
      if (checkDecisionKey(keyFile, { read: true }) !== apiKey) {
        throw new Conflict(`${keyFile} and ${legacyDecide}: conflicting decision keys; resolve the conflict and retry`);
      }
    } else {
      key = Buffer.from(apiKey);
    }
  } else if (current.decide) {
    checkDecisionKey(keyFile);
  }
  if (additions || !user) document.set("version", 3);
  const yaml = sources.length && (additions || !user) ? document.toString() : null;
  const merged = yaml ? parseConfig(configFile, yaml) : user;
  if (yaml) validateLayer(merged, "user");
  if (merged?.data.decide && (!merged.data.decide.endpoint || !merged.data.decide.model)) {
    throw new Conflict(`${configFile}: decide requires endpoint and model; complete the settings and retry`);
  }
  if (!sources.length) return { user, previousUser: user };
  const files = new Map([
    ...(key ? [[keyFile, ["file", key, 0o600]]] : []),
    ...(yaml ? [[configFile, ["file", Buffer.from(yaml), 0o600]]] : []),
    [marker, ["file", Buffer.from("1\n"), 0o600]],
  ]);
  return { user: merged, previousUser: user, files, publish() {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    inspectConfigFile(configFile, home);
    const create = (temporary, target) => {
      try { fs.linkSync(temporary, target); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        throw new Conflict(`${target}: appeared during migration; retry to validate the existing file`);
      }
    };
    const checkConfig = () => {
      if (user && (!present(configFile) || !fs.readFileSync(configFile).equals(Buffer.from(user.source)))) {
        throw new Conflict(`${configFile}: changed during migration; retry to validate the existing file`);
      }
    };
    checkConfig();
    if (key) atomic(keyFile, key, 0o600, create);
    if (yaml) atomic(configFile, Buffer.from(yaml), 0o600, user ? (temporary, target) => {
      checkConfig();
      fs.renameSync(temporary, target);
    } : create);
    atomic(marker, Buffer.from("1\n"));
    console.log(`Migrated ${sources.length} legacy configuration file(s) to ${configFile}${key ? ` and ${keyFile}` : ""}`);
  } };
}
