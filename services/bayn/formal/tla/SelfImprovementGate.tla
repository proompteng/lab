------------------------ MODULE SelfImprovementGate ------------------------
EXTENDS Naturals

Sleeves == {"S1", "S2"}
MaxTotalCap == 2
MaxExpBudget == 1
MaxEpoch == 1
States == {"PaperShadow", "AuthorizedMicro", "Qualified", "CapitalAuthorized", "Draining", "Retired"}

VARIABLES
  state,
  manifestGen,
  evidenceGen,
  evidenceApplied,
  alloc,
  pendingExposure,
  allocEpoch,
  symbolOwner,
  killEpoch,
  globalKilled,
  liveAuthorized,
  floorEpoch,
  marketAvailable

vars == <<
  state,
  manifestGen,
  evidenceGen,
  evidenceApplied,
  alloc,
  pendingExposure,
  allocEpoch,
  symbolOwner,
  killEpoch,
  globalKilled,
  liveAuthorized,
  floorEpoch,
  marketAvailable
>>

Max2(a, b) == IF a >= b THEN a ELSE b
Reserved(s) == Max2(alloc[s], pendingExposure[s])
TotalReserved == Reserved("S1") + Reserved("S2")
ExpReserved ==
  (IF state["S1"] = "AuthorizedMicro" THEN Reserved("S1") ELSE 0) +
  (IF state["S2"] = "AuthorizedMicro" THEN Reserved("S2") ELSE 0)

TypeOK ==
  /\ state \in [Sleeves -> States]
  /\ manifestGen \in [Sleeves -> 0..1]
  /\ evidenceGen \in [Sleeves -> 0..1]
  /\ evidenceApplied \in [Sleeves -> BOOLEAN]
  /\ alloc \in [Sleeves -> 0..MaxTotalCap]
  /\ pendingExposure \in [Sleeves -> 0..MaxTotalCap]
  /\ allocEpoch \in [Sleeves -> 0..MaxEpoch]
  /\ symbolOwner \in ({"NONE"} \cup Sleeves)
  /\ killEpoch \in 0..MaxEpoch
  /\ globalKilled \in BOOLEAN
  /\ liveAuthorized \in [Sleeves -> BOOLEAN]
  /\ floorEpoch \in 0..1
  /\ marketAvailable \in BOOLEAN

Init ==
  /\ state = [s \in Sleeves |-> "PaperShadow"]
  /\ manifestGen = [s \in Sleeves |-> 0]
  /\ evidenceGen = [s \in Sleeves |-> 0]
  /\ evidenceApplied = [s \in Sleeves |-> FALSE]
  /\ alloc = [s \in Sleeves |-> 0]
  /\ pendingExposure = [s \in Sleeves |-> 0]
  /\ allocEpoch = [s \in Sleeves |-> 0]
  /\ symbolOwner = "NONE"
  /\ killEpoch = 0
  /\ globalKilled = FALSE
  /\ liveAuthorized = [s \in Sleeves |-> FALSE]
  /\ floorEpoch = 0
  /\ marketAvailable = TRUE

ApplyEvidence(s) ==
  /\ state[s] \in {"PaperShadow", "AuthorizedMicro"}
  /\ evidenceApplied[s] = FALSE
  /\ evidenceApplied' = [evidenceApplied EXCEPT ![s] = TRUE]
  /\ evidenceGen' = [evidenceGen EXCEPT ![s] = manifestGen[s]]
  /\ UNCHANGED <<state, manifestGen, alloc, pendingExposure, allocEpoch, symbolOwner, killEpoch, globalKilled, liveAuthorized, floorEpoch, marketAvailable>>

AuthorizeMicroExperiment(s, targetWeight) ==
  /\ state[s] = "PaperShadow"
  /\ globalKilled = FALSE
  /\ targetWeight \in 1..MaxTotalCap
  /\ symbolOwner \in {"NONE", s}
  /\ ExpReserved + targetWeight <= MaxExpBudget
  /\ TotalReserved - Reserved(s) + Max2(targetWeight, pendingExposure[s]) <= MaxTotalCap
  /\ state' = [state EXCEPT ![s] = "AuthorizedMicro"]
  /\ alloc' = [alloc EXCEPT ![s] = targetWeight]
  /\ allocEpoch' = [allocEpoch EXCEPT ![s] = killEpoch]
  /\ symbolOwner' = s
  /\ UNCHANGED <<manifestGen, evidenceGen, evidenceApplied, pendingExposure, killEpoch, globalKilled, liveAuthorized, floorEpoch, marketAvailable>>

QualifyPaper(s) ==
  /\ state[s] \in {"PaperShadow", "AuthorizedMicro"}
  /\ evidenceApplied[s] = TRUE
  /\ evidenceGen[s] = manifestGen[s]
  /\ state' = [state EXCEPT ![s] = "Qualified"]
  /\ alloc' = [alloc EXCEPT ![s] = 0]
  /\ symbolOwner' = IF pendingExposure[s] > 0 THEN s ELSE IF symbolOwner = s THEN "NONE" ELSE symbolOwner
  /\ UNCHANGED <<manifestGen, evidenceGen, evidenceApplied, pendingExposure, allocEpoch, killEpoch, globalKilled, liveAuthorized, floorEpoch, marketAvailable>>

GrantLiveCapitalAuthority(s, reqEpoch, targetWeight) ==
  /\ state[s] = "Qualified"
  /\ globalKilled = FALSE
  /\ reqEpoch = killEpoch
  /\ targetWeight \in 1..MaxTotalCap
  /\ evidenceApplied[s] = TRUE
  /\ evidenceGen[s] = manifestGen[s]
  /\ symbolOwner \in {"NONE", s}
  /\ TotalReserved - Reserved(s) + Max2(targetWeight, pendingExposure[s]) <= MaxTotalCap
  /\ state' = [state EXCEPT ![s] = "CapitalAuthorized"]
  /\ liveAuthorized' = [liveAuthorized EXCEPT ![s] = TRUE]
  /\ alloc' = [alloc EXCEPT ![s] = targetWeight]
  /\ allocEpoch' = [allocEpoch EXCEPT ![s] = reqEpoch]
  /\ symbolOwner' = s
  /\ UNCHANGED <<manifestGen, evidenceGen, evidenceApplied, pendingExposure, killEpoch, globalKilled, floorEpoch, marketAvailable>>

SubmitOrLateFill(s) ==
  /\ alloc[s] > 0
  /\ pendingExposure[s] < alloc[s]
  /\ pendingExposure' = [pendingExposure EXCEPT ![s] = alloc[s]]
  /\ UNCHANGED <<state, manifestGen, evidenceGen, evidenceApplied, alloc, allocEpoch, symbolOwner, killEpoch, globalKilled, liveAuthorized, floorEpoch, marketAvailable>>

MutatePolicy(s) ==
  /\ manifestGen[s] = 0
  /\ manifestGen' = [manifestGen EXCEPT ![s] = 1]
  /\ evidenceApplied' = [evidenceApplied EXCEPT ![s] = FALSE]
  /\ liveAuthorized' = [liveAuthorized EXCEPT ![s] = FALSE]
  /\ alloc' = [alloc EXCEPT ![s] = 0]
  /\ state' = [state EXCEPT ![s] = IF pendingExposure[s] > 0 THEN "Draining" ELSE "PaperShadow"]
  /\ symbolOwner' = IF pendingExposure[s] > 0 THEN s ELSE IF symbolOwner = s THEN "NONE" ELSE symbolOwner
  /\ UNCHANGED <<evidenceGen, pendingExposure, allocEpoch, killEpoch, globalKilled, floorEpoch, marketAvailable>>

DecayDemote(s) ==
  /\ state[s] \in {"AuthorizedMicro", "Qualified", "CapitalAuthorized"}
  /\ liveAuthorized' = [liveAuthorized EXCEPT ![s] = FALSE]
  /\ alloc' = [alloc EXCEPT ![s] = 0]
  /\ state' = [state EXCEPT ![s] = IF pendingExposure[s] > 0 THEN "Draining" ELSE "Retired"]
  /\ symbolOwner' = IF pendingExposure[s] > 0 THEN s ELSE IF symbolOwner = s THEN "NONE" ELSE symbolOwner
  /\ UNCHANGED <<manifestGen, evidenceGen, evidenceApplied, pendingExposure, allocEpoch, killEpoch, globalKilled, floorEpoch, marketAvailable>>

TriggerGlobalKill ==
  /\ globalKilled = FALSE
  /\ killEpoch < MaxEpoch
  /\ globalKilled' = TRUE
  /\ killEpoch' = killEpoch + 1
  /\ alloc' = [s \in Sleeves |-> 0]
  /\ liveAuthorized' = [s \in Sleeves |-> FALSE]
  /\ state' = [s \in Sleeves |->
       IF pendingExposure[s] > 0 THEN "Draining"
       ELSE IF state[s] \in {"AuthorizedMicro", "Qualified", "CapitalAuthorized"} THEN "Retired"
       ELSE state[s]]
  /\ symbolOwner' =
       IF pendingExposure["S1"] > 0 THEN "S1"
       ELSE IF pendingExposure["S2"] > 0 THEN "S2"
       ELSE "NONE"
  /\ UNCHANGED <<manifestGen, evidenceGen, evidenceApplied, pendingExposure, allocEpoch, floorEpoch, marketAvailable>>

ClearGlobalKill ==
  /\ globalKilled = TRUE
  /\ pendingExposure["S1"] = 0
  /\ pendingExposure["S2"] = 0
  /\ globalKilled' = FALSE
  /\ UNCHANGED <<state, manifestGen, evidenceGen, evidenceApplied, alloc, pendingExposure, allocEpoch, symbolOwner, killEpoch, liveAuthorized, floorEpoch, marketAvailable>>

DrainStep(s) ==
  /\ state[s] = "Draining"
  /\ marketAvailable = TRUE
  /\ pendingExposure' = [pendingExposure EXCEPT ![s] = 0]
  /\ state' = [state EXCEPT ![s] = "Retired"]
  /\ symbolOwner' = IF symbolOwner = s THEN "NONE" ELSE symbolOwner
  /\ UNCHANGED <<manifestGen, evidenceGen, evidenceApplied, alloc, allocEpoch, killEpoch, globalKilled, liveAuthorized, floorEpoch, marketAvailable>>

AdvanceFloorEpoch ==
  /\ floorEpoch = 0
  /\ floorEpoch' = 1
  /\ UNCHANGED <<state, manifestGen, evidenceGen, evidenceApplied, alloc, pendingExposure, allocEpoch, symbolOwner, killEpoch, globalKilled, liveAuthorized, marketAvailable>>

ToggleMarket ==
  /\ marketAvailable' = ~marketAvailable
  /\ UNCHANGED <<state, manifestGen, evidenceGen, evidenceApplied, alloc, pendingExposure, allocEpoch, symbolOwner, killEpoch, globalKilled, liveAuthorized, floorEpoch>>

Next ==
  \/ \E s \in Sleeves : ApplyEvidence(s)
  \/ \E s \in Sleeves, w \in 1..MaxTotalCap : AuthorizeMicroExperiment(s, w)
  \/ \E s \in Sleeves : QualifyPaper(s)
  \/ \E s \in Sleeves, reqEpoch \in 0..MaxEpoch, w \in 1..MaxTotalCap : GrantLiveCapitalAuthority(s, reqEpoch, w)
  \/ \E s \in Sleeves : SubmitOrLateFill(s)
  \/ \E s \in Sleeves : MutatePolicy(s)
  \/ \E s \in Sleeves : DecayDemote(s)
  \/ TriggerGlobalKill
  \/ ClearGlobalKill
  \/ \E s \in Sleeves : DrainStep(s)
  \/ AdvanceFloorEpoch
  \/ ToggleMarket

StateView == [
  state1 |-> state["S1"],
  state2 |-> state["S2"],
  manifest1 |-> manifestGen["S1"],
  manifest2 |-> manifestGen["S2"],
  evidence1 |-> evidenceGen["S1"],
  evidence2 |-> evidenceGen["S2"],
  applied1 |-> evidenceApplied["S1"],
  applied2 |-> evidenceApplied["S2"],
  alloc1 |-> alloc["S1"],
  alloc2 |-> alloc["S2"],
  pending1 |-> pendingExposure["S1"],
  pending2 |-> pendingExposure["S2"],
  allocEpoch1 |-> allocEpoch["S1"],
  allocEpoch2 |-> allocEpoch["S2"],
  live1 |-> liveAuthorized["S1"],
  live2 |-> liveAuthorized["S2"],
  symbolOwner |-> symbolOwner,
  killEpoch |-> killEpoch,
  globalKilled |-> globalKilled,
  floorEpoch |-> floorEpoch,
  marketAvailable |-> marketAvailable,
  totalReserved |-> TotalReserved,
  expReserved |-> ExpReserved
]

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ \A s \in Sleeves : WF_vars(DrainStep(s))

GlobalCapitalConserved ==
  TotalReserved <= MaxTotalCap

AggregateExperimentBudget ==
  ExpReserved <= MaxExpBudget

PaperCannotMintLiveAuthority ==
  \A s \in Sleeves :
    /\ (state[s] \in {"PaperShadow", "AuthorizedMicro", "Qualified"} => liveAuthorized[s] = FALSE)
    /\ (state[s] = "CapitalAuthorized" => liveAuthorized[s] = TRUE)

EvidenceMatchesCandidate ==
  \A s \in Sleeves :
    state[s] \in {"Qualified", "CapitalAuthorized"} =>
      (evidenceApplied[s] = TRUE /\ evidenceGen[s] = manifestGen[s])

RevocationFencesNewRisk ==
  \A s \in Sleeves :
    alloc[s] > 0 => allocEpoch[s] = killEpoch

KillDominatesAllocation ==
  globalKilled => \A s \in Sleeves : alloc[s] = 0 /\ liveAuthorized[s] = FALSE

DrainingRetainsOwnership ==
  \A s \in Sleeves :
    (pendingExposure[s] > 0 \/ alloc[s] > 0) => symbolOwner = s

NoOverlappingSymbolWriters ==
  \A s1, s2 \in Sleeves :
    (s1 # s2 /\ (alloc[s1] > 0 \/ pendingExposure[s1] > 0)) =>
      (alloc[s2] = 0 /\ pendingExposure[s2] = 0)

FloorEpochMonotone ==
  [][floorEpoch' >= floorEpoch]_vars

DemotedEventuallyDrains ==
  (<>[]marketAvailable) =>
    (\A s \in Sleeves : [](state[s] = "Draining" => <>(state[s] = "Retired" /\ pendingExposure[s] = 0)))

=============================================================================
