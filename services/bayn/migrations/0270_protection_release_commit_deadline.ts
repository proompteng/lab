import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`
    CREATE OR REPLACE FUNCTION enforce_jev_exit_commit_deadline() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE
      checked_at timestamptz;
      deadline_at timestamptz;
      v_proof_id text;
      v_max_input_age_ms bigint;
      v_release_checked_at timestamptz;
      v_max_quote_age_ms bigint;
    BEGIN
      IF NEW.document #>> '{document,strategyDecision,schemaVersion}' IN (
        'bayn.jev-exit-target.v1',
        'bayn.jev-exit-target.v2',
        'bayn.jev-exit-target.v3',
        'bayn.jev-exit-target.v4'
      ) THEN
        RAISE EXCEPTION 'retired Jev exit-target contract' USING ERRCODE = '23514';
      ELSIF NEW.document #>> '{document,strategyDecision,schemaVersion}' = 'bayn.jev-exit-target.v5' THEN
        checked_at := execution_account_commit_now(NEW.document #>> '{document,bindings,accountId}');
        deadline_at := (NEW.document #>> '{document,strategyDecision,commitDeadlineAt}')::timestamptz;
        v_proof_id := NEW.document #>> '{document,plannerInput,protectionClose,proofId}';
        IF v_proof_id IS NOT NULL THEN
          v_max_input_age_ms := (NEW.document #>> '{document,plannerInput,maximumInputAgeMs}')::bigint;
          SELECT
            (proof.evidence #>> '{readback,checkedAt}')::timestamptz,
            (cmd.exit_target #>> '{evidence,protocol,maximumQuoteAgeMs}')::bigint
          INTO
            v_release_checked_at,
            v_max_quote_age_ms
          FROM protection_release_proofs AS proof
          JOIN native_protection_cancel_commands AS cmd
            USING (intent_id, broker_order_id, requested_at)
          WHERE proof.proof_id = v_proof_id
            AND proof.evidence ->> 'cycleId' = NEW.cycle_id
            AND proof.evidence #>> '{readback,command,accountId}' = NEW.document #>> '{document,bindings,accountId}'
            AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz
              = (NEW.document #>> '{document,plannerInput,protectionClose,checkedAt}')::timestamptz
            AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz
              >= (cmd.exit_target ->> 'observedAt')::timestamptz
            AND NEW.created_at >= (proof.evidence #>> '{readback,checkedAt}')::timestamptz
            AND proof.requested_at < (cmd.exit_target ->> 'commitDeadlineAt')::timestamptz
            AND v_max_input_age_ms IS NOT NULL
            AND v_max_input_age_ms > 0
            AND checked_at >= (proof.evidence #>> '{readback,root,evidence,observedAt}')::timestamptz
            AND checked_at < (proof.evidence #>> '{readback,root,evidence,observedAt}')::timestamptz
              + v_max_input_age_ms * interval '1 millisecond'
            AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz
              >= (proof.evidence #>> '{readback,acceptedAt}')::timestamptz
            AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz
              < (proof.evidence #>> '{readback,acceptedAt}')::timestamptz
              + v_max_input_age_ms * interval '1 millisecond'
            AND cmd.exit_target = NEW.document #> '{document,strategyDecision}';
          IF v_release_checked_at IS NULL OR v_max_quote_age_ms IS NULL OR v_max_quote_age_ms <= 0 THEN
            RAISE EXCEPTION 'initial Jev exit evidence expired before transaction commitment' USING ERRCODE = '23514';
          END IF;
          deadline_at := GREATEST(deadline_at, v_release_checked_at + v_max_quote_age_ms * interval '1 millisecond');
        END IF;
        IF deadline_at IS NULL OR checked_at < NEW.created_at OR checked_at >= deadline_at THEN
          RAISE EXCEPTION 'initial Jev exit evidence expired before transaction commitment' USING ERRCODE = '23514';
        END IF;
      END IF;
      RETURN NEW;
    END
    $function$
  `
})
