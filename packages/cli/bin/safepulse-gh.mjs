#!/usr/bin/env node
import { runGhShim } from '../dist/index.js';

// Set exitCode instead of process.exit(): stdout/stderr are asynchronous when
// piped and larger than the OS pipe buffer, so an immediate exit can truncate
// output. Letting the event loop drain flushes streams before exiting.
// Pass a copy of the environment explicitly so no code path reads
// process.env implicitly. (undefined keeps the default io.)
process.exitCode = await runGhShim(process.argv.slice(2), undefined, {
  env: { ...process.env },
});
