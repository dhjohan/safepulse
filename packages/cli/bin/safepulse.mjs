#!/usr/bin/env node
import { runCli } from '../dist/index.js';

// Set exitCode instead of process.exit(): stdout is asynchronous when piped and
// larger than the OS pipe buffer, so an immediate exit can truncate a large
// JSON envelope. Letting the event loop drain flushes stdout before exiting.
process.exitCode = await runCli(process.argv.slice(2));
