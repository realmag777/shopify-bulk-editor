// The tests never touch the live sbe_core (stage 7, step 3; R-76, R-82 c,
// R-92): they run on the copy tests/helpers/global-setup.js makes for the run,
// and refuse to run without it.

import test from 'node:test';
import assert from 'node:assert/strict';

import {testConfig, testCoreName, TEST_CORE_NAME, caught} from './helpers/env.js';

test('the tests\' sbe_core is the copy the setup made - not sbe_core, not the DB_CORE_NAME of .env', () => {
  const name = testConfig().db.coreName;
  assert.equal(name, process.env.SBE_TEST_CORE);
  assert.equal(name, TEST_CORE_NAME);
  assert.notEqual(name, 'sbe_core');
  // .env, loaded by config.js, is where the live name comes from.
  if (process.env.DB_CORE_NAME) assert.notEqual(name, process.env.DB_CORE_NAME);
});

test('without the setup - or with the live name - testConfig refuses, loud, rather than land on the live sbe_core or a stale copy (R-92)', () => {
  const was = process.env.SBE_TEST_CORE;
  try {
    delete process.env.SBE_TEST_CORE;
    assert.match(caught(() => testConfig())?.message ?? '', /No test copy of sbe_core/);
    process.env.SBE_TEST_CORE = 'sbe_core';
    assert.match(caught(() => testCoreName())?.message ?? '', /live sbe_core/);
    if (process.env.DB_CORE_NAME) {
      process.env.SBE_TEST_CORE = process.env.DB_CORE_NAME;
      assert.match(caught(() => testCoreName())?.message ?? '', /live sbe_core/);
    }
  } finally {
    process.env.SBE_TEST_CORE = was;
  }
});
