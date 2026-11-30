#!/usr/bin/env node
import { runPrune } from "../skills/workbench-setup/scripts/prune.mjs";

process.exitCode = runPrune(process.argv.slice(2));
