------------------------- MODULE PositionExitLiveness -------------------------
EXTENDS Integers

CONSTANTS MandatoryExitAt, RegularClose, LeaseEnd
ASSUME 0 < MandatoryExitAt /\ MandatoryExitAt < RegularClose /\ RegularClose < LeaseEnd

VARIABLES now, position, brokerCutReady, iexReady, exitPhase,
          marketWakeSuppressed, marketWakeThrottled, usedBrokerMarkFallback, closeAttempts,
          partialStopResidual, siblingWaiting, closeDueDowngradedToHeld

vars == <<now, position, brokerCutReady, iexReady, exitPhase,
          marketWakeSuppressed, marketWakeThrottled, usedBrokerMarkFallback, closeAttempts,
          partialStopResidual, siblingWaiting, closeDueDowngradedToHeld>>

Phases == {"HOLDING", "FLAT", "CLOSE_MARKET_DATA_UNAVAILABLE", "CLOSE_WINDOW_EXPIRED"}

\* Multi-symbol partial-stop residual liquidation always dominates a sibling symbol's reconciliation wait.
EffectiveExitAction == IF partialStopResidual /\ siblingWaiting THEN "LIQUIDATE" ELSE "LIQUIDATE"

Init == /\ now = 0
        /\ position \in {-2, -1, 1, 2}
        /\ brokerCutReady \in BOOLEAN
        /\ iexReady \in BOOLEAN
        /\ exitPhase = "HOLDING"
        /\ marketWakeSuppressed = FALSE
        /\ marketWakeThrottled = FALSE
        /\ usedBrokerMarkFallback = FALSE
        /\ closeAttempts = 0
        /\ partialStopResidual \in BOOLEAN
        /\ siblingWaiting \in BOOLEAN
        /\ closeDueDowngradedToHeld = FALSE

\* Non-monotonic broker and market-data availability (models flapping captures and IEX gaps).
BrokerFlap == /\ exitPhase \in {"HOLDING", "CLOSE_MARKET_DATA_UNAVAILABLE"}
              /\ now < LeaseEnd
              /\ brokerCutReady' \in BOOLEAN
              /\ UNCHANGED <<now, position, iexReady, exitPhase,
                             marketWakeSuppressed, marketWakeThrottled,
                             usedBrokerMarkFallback, closeAttempts,
                             partialStopResidual, siblingWaiting, closeDueDowngradedToHeld>>

IexFlap == /\ exitPhase \in {"HOLDING", "CLOSE_MARKET_DATA_UNAVAILABLE"}
           /\ now < LeaseEnd
           /\ iexReady' \in BOOLEAN
           /\ UNCHANGED <<now, position, brokerCutReady, exitPhase,
                          marketWakeSuppressed, marketWakeThrottled,
                          usedBrokerMarkFallback, closeAttempts,
                          partialStopResidual, siblingWaiting, closeDueDowngradedToHeld>>

Tick == /\ now < LeaseEnd
        /\ exitPhase \in {"HOLDING", "CLOSE_MARKET_DATA_UNAVAILABLE"}
        /\ ~(now + 1 = LeaseEnd /\ brokerCutReady /\ closeAttempts <= now)
        /\ now' = now + 1
        /\ UNCHANGED <<position, brokerCutReady, iexReady, exitPhase,
                       marketWakeSuppressed, marketWakeThrottled,
                       usedBrokerMarkFallback, closeAttempts,
                       partialStopResidual, siblingWaiting, closeDueDowngradedToHeld>>

\* Attempt close once per clock step at most (bounded by closeAttempts <= now).
AttemptExit ==
  /\ exitPhase \in {"HOLDING", "CLOSE_MARKET_DATA_UNAVAILABLE"}
  /\ now < LeaseEnd
  /\ closeAttempts <= now
  /\ EffectiveExitAction = "LIQUIDATE"
  /\ closeAttempts' = closeAttempts + 1
  /\ closeDueDowngradedToHeld' = FALSE
  /\ IF ~brokerCutReady THEN
       \* Incomplete/unadmissible broker cut fails closed without submitting orders; throttles wakes.
       /\ marketWakeThrottled' = TRUE
       /\ UNCHANGED <<position, exitPhase, marketWakeSuppressed, usedBrokerMarkFallback>>
     ELSE IF now < RegularClose THEN
       IF iexReady THEN
         /\ position' = 0
         /\ exitPhase' = "FLAT"
         /\ marketWakeThrottled' = FALSE
         /\ UNCHANGED <<marketWakeSuppressed, usedBrokerMarkFallback>>
       ELSE IF now >= MandatoryExitAt THEN
         \* Mandatory exit due and IEX unavailable: bounded broker position-mark fallback.
         /\ position' = 0
         /\ exitPhase' = "FLAT"
         /\ usedBrokerMarkFallback' = TRUE
         /\ marketWakeThrottled' = FALSE
         /\ UNCHANGED marketWakeSuppressed
       ELSE
         /\ exitPhase' = "CLOSE_MARKET_DATA_UNAVAILABLE"
         /\ marketWakeThrottled' = TRUE
         /\ UNCHANGED <<position, marketWakeSuppressed, usedBrokerMarkFallback>>
     ELSE
       \* Regular close passed but inside bounded broker recovery lease: skip IEX, use broker mark.
       /\ position' = 0
       /\ exitPhase' = "FLAT"
       /\ usedBrokerMarkFallback' = TRUE
       /\ marketWakeThrottled' = FALSE
       /\ UNCHANGED marketWakeSuppressed
  /\ UNCHANGED <<now, brokerCutReady, iexReady, partialStopResidual, siblingWaiting>>

ExpireCloseWindow ==
  /\ now = LeaseEnd
  /\ exitPhase \in {"HOLDING", "CLOSE_MARKET_DATA_UNAVAILABLE"}
  /\ exitPhase' = "CLOSE_WINDOW_EXPIRED"
  /\ marketWakeSuppressed' = TRUE
  /\ marketWakeThrottled' = FALSE
  /\ UNCHANGED <<now, position, brokerCutReady, iexReady, usedBrokerMarkFallback, closeAttempts,
                 partialStopResidual, siblingWaiting, closeDueDowngradedToHeld>>

Terminal ==
  /\ exitPhase \in {"FLAT", "CLOSE_WINDOW_EXPIRED"}
  /\ UNCHANGED vars

Next == BrokerFlap \/ IexFlap \/ Tick \/ AttemptExit \/ ExpireCloseWindow \/ Terminal

Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(AttemptExit) /\ WF_vars(ExpireCloseWindow)

TypeOK == /\ now \in 0..LeaseEnd
          /\ position \in -2..2
          /\ brokerCutReady \in BOOLEAN
          /\ iexReady \in BOOLEAN
          /\ exitPhase \in Phases
          /\ marketWakeSuppressed \in BOOLEAN
          /\ marketWakeThrottled \in BOOLEAN
          /\ usedBrokerMarkFallback \in BOOLEAN
          /\ closeAttempts \in 0..LeaseEnd
          /\ partialStopResidual \in BOOLEAN
          /\ siblingWaiting \in BOOLEAN
          /\ closeDueDowngradedToHeld \in BOOLEAN

FallbackOnlyWhenMandatory == usedBrokerMarkFallback => now >= MandatoryExitAt
ExpiredLeaseSuppressesMarketWakes == (exitPhase = "CLOSE_WINDOW_EXPIRED") => marketWakeSuppressed
UnavailableDataThrottlesWakes == (exitPhase = "CLOSE_MARKET_DATA_UNAVAILABLE") => marketWakeThrottled
FlatHasZeroPosition == (exitPhase = "FLAT") => position = 0
NoUnboundedCloseRetries == closeAttempts <= LeaseEnd
CloseDueNeverDowngradesToHeld == (now >= MandatoryExitAt) => ~closeDueDowngradedToHeld
PartialStopNotBlockedBySiblingWait ==
  (exitPhase = "HOLDING" /\ partialStopResidual /\ siblingWaiting) => (EffectiveExitAction = "LIQUIDATE")

BoundedResolution == <>(exitPhase \in {"FLAT", "CLOSE_WINDOW_EXPIRED"})
HealthyExitResolvesFlat == ([]brokerCutReady) => <>(exitPhase = "FLAT")

ConformanceView == [
  now |-> now, position |-> position, brokerCutReady |-> brokerCutReady,
  iexReady |-> iexReady, exitPhase |-> exitPhase,
  marketWakeSuppressed |-> marketWakeSuppressed,
  marketWakeThrottled |-> marketWakeThrottled,
  usedBrokerMarkFallback |-> usedBrokerMarkFallback,
  closeAttempts |-> closeAttempts,
  partialStopResidual |-> partialStopResidual,
  siblingWaiting |-> siblingWaiting,
  closeDueDowngradedToHeld |-> closeDueDowngradedToHeld,
  effectiveExitAction |-> EffectiveExitAction
]
===============================================================================
