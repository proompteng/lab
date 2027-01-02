------------------------- MODULE BrokerExecutionRaces -------------------------
EXTENDS Integers

VARIABLES position, accountedPosition, side, qty, killed, closeOnly,
          brokerPhase, reconcileRequired, riskIncreasedWhileKilled,
          submitLease, brokerOrderObserved, prematureRecovery

vars == <<position, accountedPosition, side, qty, killed, closeOnly,
          brokerPhase, reconcileRequired, riskIncreasedWhileKilled,
          submitLease, brokerOrderObserved, prematureRecovery>>

Phases == {"IDLE", "SUBMIT_STARTED", "SUBMIT_UNKNOWN", "CANCEL_STARTED", "FILLED", "CANCELED"}
LeaseStates == {"NONE", "ACTIVE", "EXPIRED"}

ReducesPosition ==
  \/ (position > 0 /\ side = "SELL" /\ qty <= position)
  \/ (position < 0 /\ side = "BUY" /\ qty <= -position)

SignedDelta == IF side = "BUY" THEN qty ELSE -qty

MayAdmitSubmit ==
  /\ brokerPhase = "IDLE"
  /\ ~reconcileRequired
  /\ IF closeOnly THEN ReducesPosition ELSE ~killed

\* Negative mutation/order-presence discrepancies are deferred while the durable submit lease is active.
MutationDiscrepancyEmitted ==
  (brokerPhase = "SUBMIT_STARTED" /\ submitLease # "ACTIVE") \/ brokerPhase = "SUBMIT_UNKNOWN"

OrderPresenceDiscrepancy ==
  ((brokerPhase = "SUBMIT_STARTED" /\ submitLease # "ACTIVE") \/ brokerPhase = "SUBMIT_UNKNOWN") /\ brokerOrderObserved

Init == /\ position \in {-2, -1, 0, 1, 2}
        /\ accountedPosition = position
        /\ side \in {"BUY", "SELL"}
        /\ qty \in 1..2
        /\ killed \in BOOLEAN
        /\ closeOnly \in BOOLEAN
        /\ brokerPhase = "IDLE"
        /\ reconcileRequired = FALSE
        /\ riskIncreasedWhileKilled = FALSE
        /\ submitLease = "NONE"
        /\ brokerOrderObserved = FALSE
        /\ prematureRecovery = FALSE

AdmitSubmit ==
  /\ MayAdmitSubmit
  /\ brokerPhase' = "SUBMIT_STARTED"
  /\ submitLease' = "ACTIVE"
  /\ brokerOrderObserved' = FALSE
  /\ riskIncreasedWhileKilled' = (killed /\ ~ReducesPosition)
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, reconcileRequired, prematureRecovery>>

\* Unlocked POST /v2/orders reaches broker before TX 3 persists SUBMIT_ACCEPTED.
BrokerOrderVisibleDuringInFlight ==
  /\ brokerPhase = "SUBMIT_STARTED"
  /\ ~brokerOrderObserved
  /\ brokerOrderObserved' = TRUE
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, brokerPhase, reconcileRequired, riskIncreasedWhileKilled, submitLease, prematureRecovery>>

\* In-flight submit lease expires past BAYN_OPERATION_TIMEOUT_MS without TX 3 completion.
LeaseExpire ==
  /\ brokerPhase = "SUBMIT_STARTED"
  /\ submitLease = "ACTIVE"
  /\ submitLease' = "EXPIRED"
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, brokerPhase, reconcileRequired, riskIncreasedWhileKilled, brokerOrderObserved, prematureRecovery>>

\* Concurrent recover may mark SUBMIT_STARTED unknown only after the submit lease expires.
RecoverAfterLeaseExpiry ==
  /\ brokerPhase = "SUBMIT_STARTED"
  /\ submitLease = "EXPIRED"
  /\ brokerPhase' = "SUBMIT_UNKNOWN"
  /\ submitLease' = "NONE"
  /\ reconcileRequired' = TRUE
  /\ prematureRecovery' = (submitLease = "ACTIVE")
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled, brokerOrderObserved>>

\* Broker fills directly on accepted submit (or WebSocket fill during active lease); TX 3 clears submit lease.
DirectFill ==
  /\ brokerPhase = "SUBMIT_STARTED"
  /\ brokerPhase' = "FILLED"
  /\ submitLease' = "NONE"
  /\ brokerOrderObserved' = TRUE
  /\ position' = position + SignedDelta
  /\ reconcileRequired' = TRUE
  /\ UNCHANGED <<accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled, prematureRecovery>>

\* Transport timeout leaves submission uncertain; TX 3 clears submit lease and reconciliation is mandatory.
SubmitTimeoutUnknown ==
  /\ brokerPhase = "SUBMIT_STARTED"
  /\ brokerPhase' = "SUBMIT_UNKNOWN"
  /\ submitLease' = "NONE"
  /\ reconcileRequired' = TRUE
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled, brokerOrderObserved, prematureRecovery>>

\* Realistic async broker fill while client observes SUBMIT_UNKNOWN.
AsyncFillDuringUnknown ==
  /\ brokerPhase = "SUBMIT_UNKNOWN"
  /\ brokerPhase' = "FILLED"
  /\ position' = position + SignedDelta
  /\ reconcileRequired' = TRUE
  /\ UNCHANGED <<accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled, submitLease, brokerOrderObserved, prematureRecovery>>

\* Cancellation initiated on a working order.
StartCancel ==
  /\ brokerPhase = "SUBMIT_STARTED"
  /\ brokerPhase' = "CANCEL_STARTED"
  /\ submitLease' = "NONE"
  /\ reconcileRequired' = TRUE
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled, brokerOrderObserved, prematureRecovery>>

\* TOCTOU race: broker fills the order before cancel arrives.
AsyncFillRacingCancel ==
  /\ brokerPhase = "CANCEL_STARTED"
  /\ brokerPhase' = "FILLED"
  /\ position' = position + SignedDelta
  /\ reconcileRequired' = TRUE
  /\ UNCHANGED <<accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled, submitLease, brokerOrderObserved, prematureRecovery>>

\* Clean cancel completed with zero fill.
CancelConfirmed ==
  /\ brokerPhase = "CANCEL_STARTED"
  /\ brokerPhase' = "CANCELED"
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, reconcileRequired, riskIncreasedWhileKilled, submitLease, brokerOrderObserved, prematureRecovery>>

\* Exact reconciliation settles accounted inventory once broker state is terminal.
ReconcileExact ==
  /\ reconcileRequired
  /\ brokerPhase \in {"FILLED", "CANCELED"}
  /\ accountedPosition' = position
  /\ reconcileRequired' = FALSE
  /\ UNCHANGED <<position, side, qty, killed, closeOnly, brokerPhase, riskIncreasedWhileKilled, submitLease, brokerOrderObserved, prematureRecovery>>

\* Resolve unknown order that never reached broker.
UnknownNotFound ==
  /\ brokerPhase = "SUBMIT_UNKNOWN"
  /\ brokerPhase' = "CANCELED"
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, reconcileRequired, riskIncreasedWhileKilled, submitLease, brokerOrderObserved, prematureRecovery>>

Terminal ==
  /\ (brokerPhase = "IDLE" /\ ~MayAdmitSubmit) \/ (brokerPhase \in {"FILLED", "CANCELED"} /\ ~reconcileRequired)
  /\ UNCHANGED vars

Next == AdmitSubmit \/ BrokerOrderVisibleDuringInFlight \/ LeaseExpire \/ RecoverAfterLeaseExpiry
     \/ DirectFill \/ SubmitTimeoutUnknown \/ AsyncFillDuringUnknown
     \/ StartCancel \/ AsyncFillRacingCancel \/ CancelConfirmed \/ UnknownNotFound
     \/ ReconcileExact \/ Terminal

Spec == Init /\ [][Next]_vars /\ WF_vars(ReconcileExact)

TypeOK == /\ position \in -4..4
          /\ accountedPosition \in -4..4
          /\ side \in {"BUY", "SELL"}
          /\ qty \in 1..2
          /\ killed \in BOOLEAN
          /\ closeOnly \in BOOLEAN
          /\ brokerPhase \in Phases
          /\ reconcileRequired \in BOOLEAN
          /\ riskIncreasedWhileKilled \in BOOLEAN
          /\ submitLease \in LeaseStates
          /\ brokerOrderObserved \in BOOLEAN
          /\ prematureRecovery \in BOOLEAN

NoRiskIncreasingCloseUnderKill == ~riskIncreasedWhileKilled
UnreconciledFillRequiresReconciliation == (accountedPosition # position) => reconcileRequired
NoNewSubmitWhileUnreconciled == reconcileRequired => ~MayAdmitSubmit
NoFalseKillDuringActiveSubmitLease ==
  (brokerPhase = "SUBMIT_STARTED" /\ submitLease = "ACTIVE") =>
    (~MutationDiscrepancyEmitted /\ ~OrderPresenceDiscrepancy)
NoPrematureRecoveryDuringActiveLease == ~prematureRecovery
SubmitLeaseMatchesInFlight ==
  (submitLease \in {"ACTIVE", "EXPIRED"}) => (brokerPhase = "SUBMIT_STARTED")

ReconciliationConverges ==
  (brokerPhase \in {"FILLED", "CANCELED"} /\ reconcileRequired) ~> (accountedPosition = position /\ ~reconcileRequired)

ConformanceView == [
  position |-> position, accountedPosition |-> accountedPosition,
  side |-> side, qty |-> qty, killed |-> killed, closeOnly |-> closeOnly,
  brokerPhase |-> brokerPhase, reconcileRequired |-> reconcileRequired,
  reducesPosition |-> ReducesPosition, mayAdmitSubmit |-> MayAdmitSubmit,
  submitLease |-> submitLease, brokerOrderObserved |-> brokerOrderObserved,
  mutationDiscrepancy |-> MutationDiscrepancyEmitted,
  orderPresenceDiscrepancy |-> OrderPresenceDiscrepancy,
  prematureRecovery |-> prematureRecovery
]
===============================================================================
