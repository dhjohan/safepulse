#!/usr/bin/env node
import { startNodeHost } from '../dist/node-host.js';

const exitCode = await startNodeHost(process.argv.slice(2));
process.exit(exitCode);
