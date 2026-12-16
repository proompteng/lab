import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE jev_be30_commands (
    intent_id text PRIMARY KEY,
    account_id text NOT NULL,
    command_hash text NOT NULL UNIQUE CHECK (command_hash ~ '^[a-f0-9]{64}$'),
    command jsonb NOT NULL CHECK (
      jsonb_typeof(command) = 'object' AND
      command->>'schemaVersion' IS NOT DISTINCT FROM 'bayn.jev-be30.v1' AND
      command->>'intentId' IS NOT DISTINCT FROM intent_id AND
      command->>'accountId' IS NOT DISTINCT FROM account_id AND
      COALESCE(command->>'requestHash','') ~ '^[a-f0-9]{64}$' AND
      COALESCE(command->>'replacementClientOrderId','') <> '' AND
      COALESCE(command #>> '{snapshot,protection,identity,brokerOrderId}','') <> '' AND
      COALESCE(command->>'stopPriceMicros','') ~ '^[1-9][0-9]*$' AND
      COALESCE(command->>'stopLimitPriceMicros','') ~ '^[1-9][0-9]*$'
    ),
    admitted_at timestamptz NOT NULL,
    FOREIGN KEY (intent_id, account_id) REFERENCES intents(intent_id, account_id) ON DELETE RESTRICT,
    CHECK (COALESCE((command->>'validUntil')::timestamptz > admitted_at, false))
  )`
  yield* sql`CREATE UNIQUE INDEX jev_be30_stop_identity ON jev_be30_commands
    (account_id, (command #>> '{snapshot,protection,identity,brokerOrderId}'))`
  yield* sql`CREATE TRIGGER jev_be30_commands_immutable BEFORE UPDATE OR DELETE ON jev_be30_commands
    FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation()`
  yield* sql`CREATE TRIGGER jev_be30_commands_no_truncate BEFORE TRUNCATE ON jev_be30_commands
    FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation()`
  yield* sql`CREATE FUNCTION enforce_jev_replaced_stop() RETURNS trigger LANGUAGE plpgsql AS $guard$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM jev_be30_commands b
        JOIN intents i USING (intent_id, account_id)
        JOIN authority_generations g ON g.generation_hash = i.authority_generation_hash
        WHERE b.intent_id = NEW.intent_id AND b.account_id = NEW.account_id
          AND g.strategy_parameter_schema_version = 'bayn.jev.protocol.v47'
          AND b.command->>'authorityGenerationHash' = i.authority_generation_hash
          AND b.command->>'cycleId' = i.cycle_id AND i.symbol = NEW.symbol
          AND b.command->>'parentBrokerOrderId' = NEW.parent_broker_order_id
          AND b.command #>> '{snapshot,protection,identity,brokerOrderId}' = NEW.broker_order_id
          AND b.command #>> '{snapshot,protection,identity,currentClientOrderId}' = NEW.client_order_id
          AND (b.command #>> '{snapshot,protection,stopQuantityAtoms}')::numeric = NEW.quantity_atoms
          AND (b.command #>> '{snapshot,protection,stopPriceMicros}')::numeric = NEW.stop_price_micros
          AND (b.command #>> '{snapshot,protection,stopLimitPriceMicros}')::numeric = NEW.limit_price_micros
          AND NEW.side = CASE b.command #>> '{snapshot,side}' WHEN 'LONG' THEN 'SELL' WHEN 'SHORT' THEN 'BUY' END
      ) THEN
        RAISE EXCEPTION 'superseded stop lacks its exact v47 command' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END $guard$`
  yield* sql`CREATE TRIGGER orders_jev_replaced_stop BEFORE INSERT ON orders
    FOR EACH ROW WHEN (NEW.status = 'REPLACED') EXECUTE FUNCTION enforce_jev_replaced_stop()`
  yield* sql`DO $body$
    DECLARE
      guard text;
      definition text;
    BEGIN
      FOREACH guard IN ARRAY ARRAY['orders_status_check','orders_status_quantity_check'] LOOP
        SELECT pg_get_constraintdef(oid) INTO STRICT definition FROM pg_constraint
          WHERE conrelid='orders'::regclass AND conname=guard;
        IF left(definition, 6)<>'CHECK ' OR strpos(definition, 'REPLACED')>0 THEN
          RAISE EXCEPTION 'unexpected protection order status guard: %', guard;
        END IF;
        EXECUTE format('ALTER TABLE orders DROP CONSTRAINT %I, ADD CONSTRAINT %I CHECK (%s OR
          (status=''REPLACED'' AND intent_id IS NOT NULL AND parent_broker_order_id IS NOT NULL
          AND order_type=''STOP_LIMIT'' AND quantity_atoms IS NOT NULL AND filled_quantity_atoms=0)) NOT VALID',
          guard, guard, substr(replace(definition,' NOT VALID',''),7));
      END LOOP;
    END $body$`
})
