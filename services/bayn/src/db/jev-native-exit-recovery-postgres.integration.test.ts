import { setDefaultTimeout, test } from 'bun:test'
import { OrderSide } from '../execution/contracts'
import { describeNativeJevPostgres } from './jev-native-postgres.test-support'
import { nativeExitPersistence } from './jev-native-exit-postgres.test-support'

setDefaultTimeout(30_000)

describeNativeJevPostgres((postgres) => {
  test.each([
    'fee-source',
    'recovery',
    'timed-recovery',
    'protection-committed-ack-loss',
    'protection-receipt-missing',
    'protection-native-tp-keeps-coverage',
    'protection-partial-stop-lost-receipt',
    'protection-partial-stop-lease-exhausted',
    'protection-partial-target-lost-receipt',
    'protection-partial-target-lease-exhausted',
  ])('native exit persistence: %s', (scenario) => nativeExitPersistence(postgres, scenario), 30_000)
})

describeNativeJevPostgres((postgres) => {
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'partial-target %s with a canceled stop closes only the reconciled residual after a late fill',
    (side) => nativeExitPersistence(postgres, 'protection-partial-target-late-fill', side),
    30_000,
  )
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'partial-stop %s cancels once and closes the reconciled residual after contention and restart',
    (side) => nativeExitPersistence(postgres, 'protection-partial-stop', side),
    30_000,
  )
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'partial-stop %s sees a late disposal and refuses a lagging position at the close',
    (side) => nativeExitPersistence(postgres, 'protection-partial-stop-late-fill', side),
    30_000,
  )
  test.each([OrderSide.Buy, OrderSide.Sell])(
    'BE30 %s reserves one PATCH, proves broker lineage and protects the position after restart',
    (side) => nativeExitPersistence(postgres, 'protection-be30', side),
    30_000,
  )
}, true)
