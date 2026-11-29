------------------------- MODULE BrokerExecutionRaces -------------------------
EXTENDS Integers

VARIABLES position, accountedPosition, side, qty, killed, closeOnly,
          brokerPhase, reconcileRequired, riskIncreasedWhileKilled

vars == <<position, accountedPosition, side, qty, killed, closeOnly,
          brokerPhase, reconcileRequired, riskIncreasedWhileKilled>>

Phases == {"IDLE", "SUBMIT_STARTED", "SUBMIT_UNKNOWN", "CANCEL_STARTED", "FILLED", "CANCELED"}

ReducesPosition ==
  \/ (position > 0 /\ side = "SELL" /\ qty <= position)
  \/ (position < 0 /\ side = "BUY" /\ qty <= -position)

SignedDelta == IF side = "BUY" THEN qty ELSE -qty

MayAdmitSubmit ==
  /\ brokerPhase = "IDLE"
  /\ ~reconcileRequired
  /\ IF closeOnly THEN ReducesPosition ELSE ~killed

Init == /\ position \in {-2, -1, 0, 1, 2}
        /\ accountedPosition = position
        /\ side \in {"BUY", "SELL"}
        /\ qty \in 1..2
        /\ killed \in BOOLEAN
        /\ closeOnly \in BOOLEAN
        /\ brokerPhase = "IDLE"
        /\ reconcileRequired = FALSE
        /\ riskIncreasedWhileKilled = FALSE

AdmitSubmit ==
  /\ MayAdmitSubmit
  /\ brokerPhase' = "SUBMIT_STARTED"
  /\ riskIncreasedWhileKilled' = (killed /\ ~ReducesPosition)
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, reconcileRequired>>

\* Broker fills directly on accepted submit.
DirectFill ==
  /\ brokerPhase = "SUBMIT_STARTED"
  /\ brokerPhase' = "FILLED"
  /\ position' = position + SignedDelta
  /\ reconcileRequired' = TRUE
  /\ UNCHANGED <<accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled>>

\* Transport timeout leaves submission uncertain; reconciliation is mandatory.
SubmitTimeoutUnknown ==
  /\ brokerPhase = "SUBMIT_STARTED"
  /\ brokerPhase' = "SUBMIT_UNKNOWN"
  /\ reconcileRequired' = TRUE
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled>>

\* Realistic async broker fill while client observes SUBMIT_UNKNOWN.
AsyncFillDuringUnknown ==
  /\ brokerPhase = "SUBMIT_UNKNOWN"
  /\ brokerPhase' = "FILLED"
  /\ position' = position + SignedDelta
  /\ reconcileRequired' = TRUE
  /\ UNCHANGED <<accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled>>

\* Cancellation initiated on a working order.
StartCancel ==
  /\ brokerPhase = "SUBMIT_STARTED"
  /\ brokerPhase' = "CANCEL_STARTED"
  /\ reconcileRequired' = TRUE
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled>>

\* TOCTOU race: broker fills the order before cancel arrives.
AsyncFillRacingCancel ==
  /\ brokerPhase = "CANCEL_STARTED"
  /\ brokerPhase' = "FILLED"
  /\ position' = position + SignedDelta
  /\ reconcileRequired' = TRUE
  /\ UNCHANGED <<accountedPosition, side, qty, killed, closeOnly, riskIncreasedWhileKilled>>

\* Clean cancel completed with zero fill.
CancelConfirmed ==
  /\ brokerPhase = "CANCEL_STARTED"
  /\ brokerPhase' = "CANCELED"
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, reconcileRequired, riskIncreasedWhileKilled>>

\* Exact reconciliation settles accounted inventory once broker state is terminal.
ReconcileExact ==
  /\ reconcileRequired
  /\ brokerPhase \in {"FILLED", "CANCELED"}
  /\ accountedPosition' = position
  /\ reconcileRequired' = FALSE
  /\ UNCHANGED <<position, side, qty, killed, closeOnly, brokerPhase, riskIncreasedWhileKilled>>

\* Resolve unknown order that never reached broker.
UnknownNotFound ==
  /\ brokerPhase = "SUBMIT_UNKNOWN"
  /\ brokerPhase' = "CANCELED"
  /\ UNCHANGED <<position, accountedPosition, side, qty, killed, closeOnly, reconcileRequired, riskIncreasedWhileKilled>>

Terminal ==
  /\ (brokerPhase = "IDLE" /\ ~MayAdmitSubmit) \/ (brokerPhase \in {"FILLED", "CANCELED"} /\ ~reconcileRequired)
  /\ UNCHANGED vars

Next == AdmitSubmit \/ DirectFill \/ SubmitTimeoutUnknown \/ AsyncFillDuringUnknown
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

NoRiskIncreasingCloseUnderKill == ~riskIncreasedWhileKilled
UnreconciledFillRequiresReconciliation == (accountedPosition # position) => reconcileRequired
NoNewSubmitWhileUnreconciled == reconcileRequired => ~MayAdmitSubmit

ReconciliationConverges ==
  (brokerPhase \in {"FILLED", "CANCELED"} /\ reconcileRequired) ~> (accountedPosition = position /\ ~reconcileRequired)

ConformanceView == [
  position |-> position, accountedPosition |-> accountedPosition,
  side |-> side, qty |-> qty, killed |-> killed, closeOnly |-> closeOnly,
  brokerPhase |-> brokerPhase, reconcileRequired |-> reconcileRequired,
  reducesPosition |-> ReducesPosition, mayAdmitSubmit |-> MayAdmitSubmit
]
===============================================================================
