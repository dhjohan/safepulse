import { expect, test } from 'vitest';

import { CORE_PACKAGE_NAME } from './index.js';

test('core source exports the package identifier', () => {
  expect(CORE_PACKAGE_NAME).toBe('@safepulse/core');
});
