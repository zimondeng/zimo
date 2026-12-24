#!/usr/bin/env node
import { runZimoCli } from "../cli/zimo.js";

const exitCode = await runZimoCli(process.argv.slice(2));
process.exitCode = exitCode;
