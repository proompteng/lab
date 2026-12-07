module
import Lean.Elab.Tactic.Omega

@[expose] public section

namespace Bayn

structure BidPosition where
  symbol : String
  quantity : Nat
  bidMicros : Nat
  costBasisMicros : Nat
  deriving Repr, DecidableEq

def bidPositionValue (p : BidPosition) : Nat := p.quantity * p.bidMicros / 1000000000

def bidInventoryValue (positions : List BidPosition) : Nat := (positions.map bidPositionValue).sum

def bidInventoryValid (positions : List BidPosition) : Prop :=
  (positions.map BidPosition.symbol).Nodup ∧ ∀ p ∈ positions, 0 < p.quantity ∧ 0 < p.bidMicros

instance (positions : List BidPosition) : Decidable (bidInventoryValid positions) := by
  unfold bidInventoryValid
  infer_instance

def bidMarkedEquity (cash : Option Int) (positions : Option (List BidPosition)) : Option Int :=
  match cash, positions with
  | some amount, some values => if bidInventoryValid values then some (amount + bidInventoryValue values) else none
  | _, _ => none

theorem unknown_cash_has_no_equity (ps : Option (List BidPosition)) : bidMarkedEquity none ps = none := by
  cases ps <;> rfl

theorem unknown_inventory_has_no_equity (cash : Int) : bidMarkedEquity (some cash) none = none := rfl

theorem invalid_inventory_has_no_equity (cash : Int) (ps : List BidPosition) (h : ¬bidInventoryValid ps) :
    bidMarkedEquity (some cash) (some ps) = none := by simp [bidMarkedEquity, h]

theorem bid_mark_conserves_cash_inventory (cash total : Int) (ps : List BidPosition)
    (h : bidMarkedEquity (some cash) (some ps) = some total) :
    total = cash + bidInventoryValue ps ∧ bidInventoryValid ps := by
  change (if bidInventoryValid ps then some (cash + bidInventoryValue ps) else none) = some total at h
  split at h
  next valid => simp only [Option.some.injEq] at h; exact ⟨h.symm, valid⟩
  next => contradiction

theorem flat_inventory_is_cash (cash : Int) : bidMarkedEquity (some cash) (some []) = some cash := by
  simp [bidMarkedEquity, bidInventoryValid, bidInventoryValue]

theorem bid_value_never_rounds_up (p : BidPosition) :
    bidPositionValue p * 1000000000 ≤ p.quantity * p.bidMicros := by
  exact Nat.div_mul_le_self _ _

theorem duplicated_position_cannot_create_equity (cash : Int) (p : BidPosition) (ps : List BidPosition) :
    bidMarkedEquity (some cash) (some (p :: p :: ps)) = none := by
  simp [bidMarkedEquity, bidInventoryValid]

theorem reachable_fractional_bid_mark :
    bidMarkedEquity (some 100) (some [{ symbol := "AAPL", quantity := 1500000001, bidMicros := 100000001, costBasisMicros := 150000000 }]) =
      some 150000101 := by decide

structure MarkedInventoryValue where
  equity : Int
  unrealized : Int
  positionCount : Nat
  deriving Repr, DecidableEq

def bidMarkedValue (cash : Option Int) (positions : Option (List BidPosition)) : Option MarkedInventoryValue :=
  match bidMarkedEquity cash positions, positions with
  | some equity, some ps => some {
      equity := equity,
      unrealized := (bidInventoryValue ps : Int) - (ps.map BidPosition.costBasisMicros).sum,
      positionCount := ps.length
    }
  | _, _ => none

theorem marked_unrealized_uses_actual_basis (cash : Option Int) (ps : List BidPosition) (value : MarkedInventoryValue)
    (h : bidMarkedValue cash (some ps) = some value) :
    value.unrealized + (ps.map BidPosition.costBasisMicros).sum = bidInventoryValue ps := by
  cases known : bidMarkedEquity cash (some ps) with
  | none => simp [bidMarkedValue, known] at h
  | some equity =>
    simp only [bidMarkedValue, known, Option.some.injEq] at h
    rw [← h]
    dsimp
    omega

theorem missing_cash_cannot_measure_unrealized (ps : Option (List BidPosition)) : bidMarkedValue none ps = none := by
  cases ps <;> rfl

theorem reachable_marked_gain_with_open_inventory :
    bidMarkedValue (some 100) (some [{ symbol := "AAPL", quantity := 1500000001, bidMicros := 100000001, costBasisMicros := 150000000 }]) = some { equity := 150000101, unrealized := 1, positionCount := 1 } := by decide

/-- Signed position valuation covering both long bid marks (floor) and equity short ask marks (ceiling liability). -/
structure SignedPosition where
  symbol : String
  quantity : Int
  priceMicros : Int
  askQuoted : Bool
  costBasisMicros : Int
  deriving Repr, DecidableEq

def signedPositionValue (p : SignedPosition) : Int :=
  if p.quantity < 0 then
    -((-p.quantity * p.priceMicros + 999999999) / 1000000000)
  else
    (p.quantity * p.priceMicros) / 1000000000

def signedInventoryValue (positions : List SignedPosition) : Int :=
  (positions.map signedPositionValue).sum

def signedPositionValid (p : SignedPosition) : Prop :=
  p.quantity ≠ 0 ∧ 0 < p.priceMicros ∧ decide (p.quantity < 0) = p.askQuoted ∧
  if p.quantity < 0 then p.costBasisMicros ≤ 0 ∧ p.symbol.toList.contains '/' = false
  else 0 ≤ p.costBasisMicros

instance (p : SignedPosition) : Decidable (signedPositionValid p) := by
  unfold signedPositionValid
  infer_instance

def signedInventoryValid (positions : List SignedPosition) : Prop :=
  (positions.map SignedPosition.symbol).Nodup ∧ ∀ p ∈ positions, signedPositionValid p

instance (positions : List SignedPosition) : Decidable (signedInventoryValid positions) := by
  unfold signedInventoryValid
  infer_instance

def signedMarkedEquity (cash : Option Int) (positions : Option (List SignedPosition)) : Option Int :=
  match cash, positions with
  | some amount, some values => if signedInventoryValid values then some (amount + signedInventoryValue values) else none
  | _, _ => none

def signedMarkedValue (cash : Option Int) (positions : Option (List SignedPosition)) : Option MarkedInventoryValue :=
  match signedMarkedEquity cash positions, positions with
  | some equity, some ps => some {
      equity := equity,
      unrealized := signedInventoryValue ps - (ps.map SignedPosition.costBasisMicros).sum,
      positionCount := ps.length
    }
  | _, _ => none

theorem signed_value_never_invents_equity (p : SignedPosition) (positivePrice : 0 < p.priceMicros) :
    signedPositionValue p * 1000000000 ≤ p.quantity * p.priceMicros := by
  unfold signedPositionValue
  split
  · rename_i short
    have nonneg : 0 ≤ -p.quantity * p.priceMicros := Int.mul_nonneg (by omega) (by omega)
    have hmul : -p.quantity * p.priceMicros = -(p.quantity * p.priceMicros) := by
      rw [Int.neg_mul]
    have hceil : (-p.quantity * p.priceMicros) ≤ ((-p.quantity * p.priceMicros + 999999999) / 1000000000) * 1000000000 := by
      omega
    omega
  · rename_i nonnegQty
    have nonneg : 0 ≤ p.quantity * p.priceMicros := Int.mul_nonneg (by omega) (by omega)
    omega

theorem short_crypto_cannot_be_marked (cash : Int) (p : SignedPosition)
    (short : p.quantity < 0) (crypto : p.symbol.toList.contains '/' = true) :
    signedMarkedEquity (some cash) (some [p]) = none := by
  have invalid : ¬signedInventoryValid [p] := by
    intro h
    have hp := h.2 p (by simp)
    unfold signedPositionValid at hp
    simp [short] at hp
    have hmem : '/' ∈ p.symbol.toList := by simpa using crypto
    exact hp.2.2.2.2 hmem
  simp [signedMarkedEquity, invalid]

theorem short_position_requires_ask_quote (cash : Int) (p : SignedPosition)
    (short : p.quantity < 0) (bidOnly : p.askQuoted = false) :
    signedMarkedEquity (some cash) (some [p]) = none := by
  have invalid : ¬signedInventoryValid [p] := by
    intro h
    have hp := h.2 p (by simp)
    unfold signedPositionValid at hp
    simp [short, bidOnly] at hp
  simp [signedMarkedEquity, invalid]

theorem signed_mark_conserves_cash_inventory (cash total : Int) (ps : List SignedPosition)
    (h : signedMarkedEquity (some cash) (some ps) = some total) :
    total = cash + signedInventoryValue ps ∧ signedInventoryValid ps := by
  change (if signedInventoryValid ps then some (cash + signedInventoryValue ps) else none) = some total at h
  split at h
  next valid => simp only [Option.some.injEq] at h; exact ⟨h.symm, valid⟩
  next => contradiction

theorem signed_unrealized_uses_actual_basis (cash : Option Int) (ps : List SignedPosition) (value : MarkedInventoryValue)
    (h : signedMarkedValue cash (some ps) = some value) :
    value.unrealized + (ps.map SignedPosition.costBasisMicros).sum = signedInventoryValue ps := by
  cases known : signedMarkedEquity cash (some ps) with
  | none => simp [signedMarkedValue, known] at h
  | some equity =>
    simp only [signedMarkedValue, known, Option.some.injEq] at h
    rw [← h]
    dsimp
    omega

theorem reachable_googl_short_ask_mark :
    signedMarkedValue (some 127915626500)
      (some [{ symbol := "GOOGL", quantity := -103000000000, priceMicros := 275880000, askQuoted := true, costBasisMicros := -27915626500 }]) =
      some { equity := 99499986500, unrealized := -500013500, positionCount := 1 } := by decide

theorem reachable_fractional_short_ceiling_liability :
    signedMarkedValue (some 1000000000)
      (some [{ symbol := "GOOGL", quantity := -1500000001, priceMicros := 100000001, askQuoted := true, costBasisMicros := -150000000 }]) =
      some { equity := 849999998, unrealized := -2, positionCount := 1 } := by decide

end Bayn
