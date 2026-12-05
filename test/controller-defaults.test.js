import test from 'node:test'
import assert from 'node:assert/strict'
import { createController } from '../controller.js'
import { Config } from '../models.js'

function fakeCtx() {
  return {
    effect: fn => fn(),
    logger: { warn: () => {} },
    get: () => undefined,
    on: () => () => {},
    inject: () => ({ dispose() {} }),
  }
}

test('controller resolves validation budget defaults from Host config unless explicitly overridden', () => {
  const ctx = fakeCtx()

  // Plain object config (what the Cordis loader passes).
  const fromObject = createController(ctx, { maxValidationRounds: 8, validationBudgetScope: 'mission' }, { stateDir: null })
  assert.deepEqual(fromObject.controllerDefaults, { maxValidationRounds: 8, validationBudgetScope: 'mission' })

  // Schemastery Config instance (what a live plugin gets).
  const fromSchema = createController(ctx, Config({ maxValidationRounds: 5, validationBudgetScope: 'milestone' }), { stateDir: null })
  assert.deepEqual(fromSchema.controllerDefaults, { maxValidationRounds: 5, validationBudgetScope: 'milestone' })

  // An explicit option (tests/embedders) wins over the configuration.
  const overridden = createController(ctx, { maxValidationRounds: 8 }, { stateDir: null, maxValidationRounds: 2 })
  assert.equal(overridden.controllerDefaults.maxValidationRounds, 2)

  // Empty config keeps the documented defaults.
  const defaults = createController(ctx, {}, { stateDir: null })
  assert.deepEqual(defaults.controllerDefaults, { maxValidationRounds: 3, validationBudgetScope: 'milestone' })

  // Out-of-range configuration falls back instead of producing a broken plan.
  const invalid = createController(ctx, { maxValidationRounds: 0, validationBudgetScope: 'weird' }, { stateDir: null })
  assert.deepEqual(invalid.controllerDefaults, { maxValidationRounds: 3, validationBudgetScope: 'milestone' })
})
