#!/usr/bin/env node
import { runZimoCli } from "../cli/entry.js";

const exitCode = await runZimoCli(process.argv.slice(2));
process.exitCode = exitCode;
