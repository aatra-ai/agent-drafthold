#!/usr/bin/env node
// The `drafthold` executable (M15). Node 24 runs this TypeScript directly.
import { runCli } from "./main.ts";

process.exitCode = await runCli(process.argv.slice(2));
// Roles leave nothing running after close; demo and one-shot commands end here too.
process.exit(process.exitCode);
