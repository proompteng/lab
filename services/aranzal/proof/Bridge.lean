import Execution
import Lean.Data.Json
open Lean Aranzal

instance (b : Book) (f : Fill) : Decidable (Backed b f) := by
  let p := executable b f = true ∧ f.symbol ≠ 0 ∧ f.lots > 0 ∧ f.price > 0 ∧ b.clock ≤ f.atNs ∧
    f.signal + f.delay = f.atNs ∧ 0 < f.delay ∧
    f.debit + f.otherReserved ≤ b.cash ∧ (f.buy = false → (f.lots : Int) ≤ b.held f.symbol)
  exact decidable_of_iff p ⟨fun h => by rcases h with ⟨x,a,c,d,e,g,i,j,k⟩; exact ⟨x,a,c,d,e,g,i,j,k⟩,
    fun h => ⟨h.admitted,h.realStock,h.shares,h.positivePrice,h.chronological,h.causal,h.delayed,h.cash,h.stock⟩⟩

def replay (b : Book) : List Fill → Option Book
  | [] => some b
  | f :: tail => if Backed b f then replay (applyFill b f) tail else none

theorem sound {start endBook : Book} {fills : List Fill} (ok : replay start fills = some endBook) :
    Trace start fills endBook := by
  induction fills generalizing start with
  | nil =>
    simp [replay] at ok
    subst endBook
    exact .empty _
  | cons f tail ih =>
    simp only [replay] at ok
    split at ok
    · exact .next ‹Backed start f› (ih ok)
    · contradiction

deriving instance FromJson for Fill
deriving instance FromJson for Position
structure Receipt where
  initial : Int
  lag : Nat
  horizon : Nat
  fills : List Fill
  finalCash : Int
  positions : List Position
  reserved : Nat
  flat : Bool
  deriving FromJson

def agrees (r : Receipt) : Bool :=
  match replay ⟨r.initial, fun _ => 0, 0, fun _ _ => 0⟩ r.fills with
  | none => false
  | some b => reportedBy r.lag r.horizon (fun _ => 0) r.fills &&
      b.cash == r.finalCash && r.positions.zipIdx.all (fun (p,j) => b.held j == p.qty) &&
      r.flat == flatCheck r.positions r.reserved && r.positions.countP occupied ≤ 4

def mutations (r : Receipt) (f : Fill) (tail : List Fill) : List Receipt :=
  let bad := [{ f with symbol := 0 }, { f with delay := 0 }, { f with signalDepth := 9 },
    { f with arrivalDepth := 9 }, { f with requested := 0 }, { f with limit := f.price - 1 },
    { f with fee := f.fee + 1 }, { f with otherReserved := r.initial.toNat }]
  let overlap := match tail with
    | [] => []
    | g :: gs =>
      let early := f.reported - 1
      [{ r with fills := f :: { g with signal := early, delay := g.atNs - early } :: gs }]
  overlap ++ (bad.map fun g => { r with fills := g :: tail }) ++
    [{ r with lag := 0 }, { r with horizon := f.reported - 1 },
     { r with fills := r.fills.reverse }, { r with reserved := 1 }, { r with flat := false },
     { r with finalCash := r.finalCash + 1 },
     { r with positions := ⟨0, true⟩ :: r.positions.drop 1 }]

def main : IO Unit := do
  let raw ← IO.FS.readFile "fills.json"
  let cases ← IO.ofExcept ((Json.parse raw).bind (fromJson? (α := List Receipt)))
  let passed := cases.filter agrees
  IO.println s!"Lean accepted {passed.length}/{cases.length} indexed ledger projections"
  let some r := cases.find? (fun x => x.flat && x.lag > 0 && x.fills.length ≥ 2)
    | throw (IO.userError "missing completed trace")
  let f :: tail := r.fills | throw (IO.userError "no execution")
  let bad := mutations r f tail
  let rejected := bad.filter (fun r => !agrees r)
  IO.println s!"Lean rejected {rejected.length}/{bad.length} deliberately altered projections"
  unless rejected.length == bad.length do throw (IO.userError "unexpected acceptance")
  unless passed.length == cases.length do throw (IO.userError "receipt mismatch")

#print axioms sound
