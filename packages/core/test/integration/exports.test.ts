import { expect, test } from 'vitest';

import * as safepulseCore from '@safepulse/core';

test('built core package exports its public entrypoint', () => {
  expect(safepulseCore.CORE_PACKAGE_NAME).toBe('@safepulse/core');
});
