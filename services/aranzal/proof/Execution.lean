import Std

namespace Aranzal

/-- All cash quantities are integer microdollars. A fee is a nonnegative total charge. -/
structure Fill where
  symbol : Nat
  buy : Bool
  lots : Nat
  price : Nat
  fee : Nat
  otherReserved : Nat
  signal : Nat
  delay : Nat
  atNs : Nat
  reported : Nat
  limit : Nat
  requested : Nat
  signalDepth : Nat
  arrivalDepth : Nat

structure Book where
  cash : Int
  held : Nat → Int
  clock : Nat
  sold : Nat → Nat → Nat

def Fill.change (f : Fill) : Int := if f.buy then (f.lots : Int) else -(f.lots : Int)
def Fill.debit (f : Fill) : Int := f.change * f.price + f.fee
def Fill.delta (f : Fill) (j : Nat) : Int := if j = f.symbol then f.change else 0

/-- Per-symbol, per-price sale totals persist until the position closes. -/
def updateSold (b : Book) (f : Fill) (symbol price : Nat) : Nat :=
  if symbol ≠ f.symbol then b.sold symbol price
  else if b.held symbol + f.change = 0 then 0
  else b.sold symbol price + (if !f.buy && price == f.price then f.lots else 0)

def applyFill (b : Book) (f : Fill) : Book :=
  ⟨b.cash - f.debit, fun j => b.held j + f.delta j, f.atNs, updateSold b f⟩

def Safe (b : Book) : Prop := 0 ≤ b.cash ∧ ∀ j, 0 ≤ b.held j

/-- q is bounded by requested size, both displayed offers, and the signal limit. -/
def buyCap (requested signalDepth arrivalDepth ask : Nat) : Nat :=
  min (min requested (5000000000 / ask)) (min (signalDepth / 10) (arrivalDepth / 10))

def executable (b : Book) (f : Fill) : Bool :=
  if f.buy then
    decide (b.held f.symbol = 0 ∧ 5000000 < f.limit ∧ f.price ≤ f.limit ∧
      f.lots ≤ buyCap f.requested f.signalDepth f.arrivalDepth f.limit)
  else
    decide (0 < f.limit ∧ f.limit ≤ f.price ∧ f.lots ≤ f.requested ∧
      f.requested ≤ f.signalDepth/10 - b.sold f.symbol f.limit ∧
      f.lots ≤ f.arrivalDepth/10 - b.sold f.symbol f.price)

/-- Cash backing includes all other reservations. A sale never borrows inventory. -/
structure Backed (b : Book) (f : Fill) : Prop where
  admitted : executable b f = true
  realStock : f.symbol ≠ 0
  shares : f.lots > 0
  positivePrice : f.price > 0
  chronological : b.clock ≤ f.atNs
  causal : f.signal + f.delay = f.atNs
  delayed : 0 < f.delay
  cash : f.debit + f.otherReserved ≤ b.cash
  stock : f.buy = false → (f.lots : Int) ≤ b.held f.symbol

theorem backed_after (b : Book) (f : Fill) (h : Backed b f) :
    (f.otherReserved : Int) ≤ (applyFill b f).cash := by
  have hcash := h.cash
  simp only [applyFill]
  omega

theorem safe_step (b : Book) (f : Fill) (h : Backed b f) (s : Safe b) :
    Safe (applyFill b f) := by
  constructor
  · exact Int.le_trans (Int.natCast_nonneg _) (backed_after b f h)
  · intro j
    have h0 := s.2 j
    by_cases eq : j = f.symbol
    · subst j
      cases side : f.buy with
      | false =>
          have h1 := h.stock side
          simp [applyFill, Fill.delta, Fill.change, side]
          omega
      | true =>
          simp [applyFill, Fill.delta, Fill.change, side]
          omega
    · simpa [applyFill, Fill.delta, eq] using h0

inductive Trace : Book → List Fill → Book → Prop
  | empty (b) : Trace b [] b
  | next {b f fs final} : Backed b f → Trace (applyFill b f) fs final → Trace b (f :: fs) final

def sum (m : Fill → Int) : List Fill → Int
  | [] => 0
  | f :: fs => m f + sum m fs

theorem conservation {a b fs} (t : Trace a fs b) :
    b.cash + sum Fill.debit fs = a.cash ∧
    ∀ j, b.held j = a.held j + sum (fun f => f.delta j) fs := by
  induction t with
  | empty => simp [sum]
  | @next a f fs b _ _ ih =>
    constructor
    · have h := ih.1
      simp only [sum, applyFill] at *
      omega
    · intro j
      have h := ih.2 j
      simp only [sum, applyFill] at *
      omega

theorem safe_prefix {a b fs} (t : Trace a fs b) (s : Safe a) : Safe b := by
  induction t with
  | empty => exact s
  | next h _ ih => exact ih (safe_step _ _ h s)

theorem chronology {a b fs} (t : Trace a fs b) :
    (∀ f ∈ fs, a.clock ≤ f.atNs ∧ f.signal < f.atNs) ∧
    fs.Pairwise (fun f g => f.atNs ≤ g.atNs) := by
  induction t with
  | empty => simp
  | @next a f fs b h _ ih =>
    constructor
    · intro g hg
      rcases List.mem_cons.mp hg with rfl | tail
      · exact ⟨h.chronological, by have := h.causal; have := h.delayed; omega⟩
      · exact ⟨Nat.le_trans h.chronological (ih.1 g tail).1, (ih.1 g tail).2⟩
    · exact List.pairwise_cons.mpr ⟨fun g hg => (ih.1 g hg).1, ih.2⟩

/-- The fill clock stays at venue time. The last visible report is local to
    each symbol. Different symbols may have overlapping orders. -/
def reportedBy (lag horizon : Nat) (ready : Nat → Nat) : List Fill → Bool
  | [] => true
  | f :: tail =>
    decide (ready f.symbol ≤ f.signal ∧ f.reported = f.atNs + lag ∧ f.reported ≤ horizon) &&
    reportedBy lag horizon (fun j => if j = f.symbol then f.reported else ready j) tail

theorem report_order {a b fs lag horizon ready} (t : Trace a fs b)
    (seen : reportedBy lag horizon ready fs = true) :
    (∀ f ∈ fs, ready f.symbol ≤ f.signal ∧ f.reported = f.atNs + lag ∧
      f.reported ≤ horizon) ∧
    fs.Pairwise (fun f g => f.reported ≤ g.reported ∧
      (f.symbol = g.symbol → f.reported ≤ g.signal)) := by
  induction t generalizing ready with
  | empty => simp
  | @next a f fs b h rest ih =>
    simp only [reportedBy, Bool.and_eq_true, decide_eq_true_eq] at seen
    obtain ⟨free, stamp, _⟩ := seen.1
    obtain ⟨visible, order⟩ := ih seen.2
    constructor
    · intro g hg
      rcases List.mem_cons.mp hg with rfl | tail
      · exact seen.1
      obtain ⟨bound, valid⟩ := visible g tail
      refine ⟨?_, valid⟩
      split at bound
      · rename_i eq; rw [eq]; have := h.causal; omega
      · exact bound
    · refine List.pairwise_cons.mpr ⟨?_, order⟩
      intro g hg
      obtain ⟨bound, stampG, _⟩ := visible g hg
      have seq : f.atNs ≤ g.atNs := ((chronology rest).1 g hg).1
      exact ⟨by omega, fun eq => by simpa [eq] using bound⟩

def Flat (b : Book) := ∀ j, b.held j = 0
def Accepted (b : Book) (pending : Nat) := Flat b ∧ pending = 0

/-- Acceptance is conditional. No theorem asserts a future counterparty. -/
theorem accepted_day {a b fs pending} (t : Trace a fs b) (start : Flat a)
    (done : Accepted b pending) :
    pending = 0 ∧ (∀ j, sum (fun f => f.delta j) fs = 0) ∧
    b.cash = a.cash - sum Fill.debit fs := by
  obtain ⟨cash, stock⟩ := conservation t
  refine ⟨done.2, ?_, by omega⟩
  intro j
  simpa [done.1 j, start j] using (stock j).symm

theorem buy_limits {q req ds da offer price : Nat} (offerOk : 0 < offer)
    (limit : price ≤ offer) (fill : q ≤ buyCap req ds da offer) :
    q ≤ req ∧ 10*q ≤ ds ∧ 10*q ≤ da ∧ q * price ≤ 5000000000 := by
  simp only [buyCap, Nat.le_min] at fill
  have cost := (Nat.le_div_iff_mul_le offerOk).mp fill.1.2
  exact ⟨fill.1.1, by omega, by omega, Nat.le_trans (Nat.mul_le_mul_left _ limit) cost⟩

/-- Even a final partial sale includes earlier consumption of the same price.
    Natural subtraction saturates when displayed depth shrinks. -/
theorem sell_limits {b : Book} {f : Fill} (h : Backed b f) (sale : f.buy = false) :
    (f.lots : Int) ≤ b.held f.symbol ∧
    10 * (b.sold f.symbol f.limit + f.lots) ≤ f.signalDepth ∧
    10 * (b.sold f.symbol f.price + f.lots) ≤ f.arrivalDepth := by
  have valid := h.admitted
  simp [executable, sale] at valid
  have := h.shares
  exact ⟨h.stock sale, by omega, by omega⟩

/-- The Rust minimum bid and strict positive spread imply a 999-share maximum. -/
theorem max_quantity {q bid ask : Nat} (floor : 5000000 ≤ bid)
    (spread : bid < ask) (budget : q * ask ≤ 5000000000) : q ≤ 999 := by
  have := Nat.mul_le_mul_left q (show 5000001 ≤ ask by omega)
  omega

/-- Reserving a new buy and releasing that reservation on its own fill. -/
theorem reservation {cash prior budget debit : Int}
    (backed : budget ≤ cash - prior) (within : debit ≤ budget) :
    prior + budget ≤ cash ∧ prior ≤ cash - debit := by omega

structure Position where
  qty : Nat
  pending : Bool

def occupied (p : Position) : Bool := decide (p.qty > 0) || p.pending

/-- A change touches one symbol. Only a new buy on a free slot can grow
    occupancy. A missed or partial sale starts from an already busy slot. -/
inductive Patch : List Position → List Position → Prop where
  | one (pref suff : List Position) (old new : Position)
      (admit : occupied old = false → occupied new = true →
          (pref ++ old :: suff).countP occupied < 4) :
      Patch (pref ++ old :: suff) (pref ++ new :: suff)

theorem slots_step {before after} (h : Patch before after)
    (cap : before.countP occupied ≤ 4) : after.countP occupied ≤ 4 := by
  cases h with
  | one pref suff old new admit =>
    cases ho : occupied old <;> cases hn : occupied new <;>
      simp [List.countP_append, ho, hn] at * <;> omega

inductive Patches : List Position → List Position → Prop
  | start (p) : Patches p p
  | step {a b c} : Patches a b → Patch b c → Patches a c

theorem slots_prefix {a b} (h : Patches a b) (start : a.countP occupied = 0) :
    b.countP occupied ≤ 4 := by
  induction h with
  | start => omega
  | step _ change ih => exact slots_step change ih

def flatCheck (ps : List Position) (reserved : Nat) : Bool :=
  (reserved == 0) && ps.all (fun p => !occupied p)

def holdings (ps : List Position) (j : Nat) : Int :=
  ((ps[j]?.map Position.qty).getD 0 : Nat)

/-- The finite check in Ledger::flat implies exact zero share imbalance
    for every symbol, zero reservations and zero pending orders. -/
theorem flat_trace {a b fs ps reserved} (t : Trace a fs b) (start : Flat a)
    (matchBook : b.held = holdings ps) (ok : flatCheck ps reserved = true) :
    reserved = 0 ∧ ps.countP Position.pending = 0 ∧
    (∀ j, sum (fun f => f.delta j) fs = 0) ∧ b.cash = a.cash - sum Fill.debit fs := by
  simp [flatCheck, List.all_eq_true, occupied] at ok
  have pending : ps.countP Position.pending = 0 := by
    apply List.countP_eq_zero.mpr
    intro p hp
    simp [(ok.2 p hp).2]
  have zero : Flat b := by
    intro j
    rw [matchBook]
    unfold holdings
    cases h : ps[j]? with
    | none => simp
    | some p => simp [(ok.2 p (List.mem_of_getElem? h)).1]
  exact ⟨ok.1, accepted_day t start ⟨zero, pending⟩⟩

/-- Session coverage is external data. A session ending early cannot satisfy
    the same predicate merely because inventory was zero at truncation. -/
def completeCheck (headerComplete : Bool) (endNs closeNs : Nat)
    (ps : List Position) (reserved : Nat) : Bool :=
  headerComplete && endNs == closeNs && flatCheck ps reserved

theorem completed {a b fs ps reserved covered endNs closeNs}
    (t : Trace a fs b) (start : Flat a) (matched : b.held = holdings ps)
    (ok : completeCheck covered endNs closeNs ps reserved = true) :
    covered = true ∧ endNs = closeNs ∧ reserved = 0 ∧ ps.countP Position.pending = 0 ∧
    (∀ j, sum (fun f => f.delta j) fs = 0) ∧ b.cash = a.cash - sum Fill.debit fs := by
  simp only [completeCheck, Bool.and_eq_true, beq_iff_eq] at ok
  exact ⟨ok.1.1, ok.1.2, flat_trace t start matched ok.2⟩

end Aranzal
