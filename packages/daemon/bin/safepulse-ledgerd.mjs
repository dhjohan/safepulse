#!/usr/bin/env node
import { startNodeHost } from '../dist/node-host.js';

// Set exitCode instead of process.exit(): stdout is asynchronous when piped and
// larger than the OS pipe buffer, so an immediate exit can truncate a large
// message. Letting the event loop drain flushes stdout before exiting.
process.exitCode = await startNodeHost(process.argv.slice(2));
