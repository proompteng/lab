"""Integer guard checks. Emitted SMT and exact negative examples are standalone."""

import argparse
import json
import subprocess
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--output", type=Path, help="existing external artifact directory")
D = parser.parse_args().output
S = 10**9
base = dict(
    q=10,
    req=10,
    held=0,
    usedSend=0,
    usedArrival=0,
    fee=35000,
    cash=500035000,
    other=0,
    ask0=50000000,
    ask1=50000000,
    bid0=49999000,
    bid1=49999000,
    ds=100,
    da=100,
    clk=360 * S,
    sent=360 * S,
    waitNs=394000000,
    now=360394000000,
    lag=197000000,
    reported=360591000000,
    asof=360591000000,
    nextIssue=360591000000,
    snapshot=360394000000,
    pub=360100000000,
    receipt=360200000000,
    slots=3,
    finish=12600 * S,
    pending=0,
    shares=0,
    terminal=12600 * S,
    reserved=0,
    duplicate=0,
    buys=39,
    allOrders=115,
    symbol=1,
    priceTotal=500000000,
    limitTotal=500000000,
    widthTotal=10000,
)
pre = "(set-logic QF_NIA)\n(set-option :timeout 5000)\n" + "".join(
    f"(declare-const {x} Int)\n" for x in base
)
pre += "(assert (and " + " ".join(f"(>= {x} 0)" for x in base) + "))\n"
common = dict(
    stock="(> symbol 0)",
    emptyQueue="(= duplicate 0)",
    nonzero="(> q 0)",
    requested="(<= q req)",
    sequence="(<= clk now)",
    delayed="(> waitNs 0)",
    due="(= (+ sent waitNs) now)",
    published="(<= pub receipt)",
    observed="(<= receipt now)",
    fresh="(<= now (+ pub 1000000000))",
    live="(< now finish)",
    uncrossed="(< bid1 ask1)",
    positive="(> bid1 0)",
    maxPrice="(<= ask1 10000000000000)",
    uncrossed0="(< bid0 ask0)",
    positive0="(> bid0 0)",
    maxPrice0="(<= ask0 10000000000000)",
    signalDepth="(<= req (div ds 10))",
    arrivalDepth="(<= q (div da 10))",
    rate="(< allOrders 120)",
)
buy = common | dict(
    unique="(= held 0)",
    floor="(>= bid0 5000000)",
    spread="(<= (* 4001 (- ask0 bid0)) (* 2 ask0))",
    offer="(<= ask1 ask0)",
    notional="(<= (* req ask0) 5000000000)",
    backed="(<= (+ (* q ask1) other fee) cash)",
    slot="(< slots 4)",
    buyRate="(< buys 40)",
    exitRoom="(< allOrders 116)",
    start="(>= sent 360000000000)",
    cutoff="(< (+ now 300000000000) finish)",
)
sell = common | dict(
    signalDepth="(<= (+ req usedSend) (div ds 10))",
    arrivalDepth="(<= (+ q usedArrival) (div da 10))",
    inventory="(<= req held)",
    bid="(<= bid0 bid1)",
    backed="(<= (+ fee other) (+ cash (* q bid1)))",
)
finish = dict(
    horizon="(= terminal finish)",
    empty="(= shares 0)",
    settled="(= pending 0)",
    released="(= reserved 0)",
)
all_queries = []
counterexamples = {}


def query(name, guards, bad=None, fix=None, answer="unsat"):
    clauses = list(guards.values())
    if bad:
        clauses += [bad]
    if fix is not None:
        clauses += [f"(= {k} {v})" for k, v in fix.items()]
    block = (
        f"; {name}\n(push)\n"
        + "".join(f"(assert {c})\n" for c in clauses)
        + "(check-sat)\n(pop)\n"
    )
    all_queries.append((name, answer, block))


def state(which):
    return base | dict(held=10) if which is sell else base


def weaken(side, checks, k, **delta):
    name = side + "_" + k
    witness = state(checks) | delta
    bad = "(not " + checks[k] + ")"
    query(name + "_enforced", checks, bad, witness)
    query(
        name + "_removed",
        {a: b for a, b in checks.items() if a != k},
        bad,
        witness,
        "sat",
    )
    counterexamples[name] = dict(removed=checks[k], witness=witness)


for side, v in [("buy", buy), ("sell", sell), ("end", finish)]:
    query(side + "_can_pass", v, fix=state(v), answer="sat")
# now is venue time. Captured book, report and permission to reuse differ.
ack = common | dict(
    frozen="(= snapshot now)",
    stamp="(= reported (+ now lag))",
    visible="(<= reported asof)",
    sameSymbol="(<= reported nextIssue)",
)
query("ack_can_pass", ack, fix=base, answer="sat")
query(
    "ack_latency",
    ack,
    "(or (> snapshot reported) (> (+ now lag) asof) (< nextIssue (+ now lag)))",
)
weaken("ack", ack, "frozen", snapshot=360591000000)
weaken("ack", ack, "stamp", reported=360394000000)
weaken("ack", ack, "visible", asof=360590999999)
weaken("ack", ack, "sameSymbol", nextIssue=360590999999)
query("nonnegative_after_buy", buy, "(< (- cash (* q ask1) fee) other)")
query("nonnegative_after_sell", sell, "(< (- (+ cash (* q bid1)) fee) other)")
query("long_only", sell, "(< (- held q) 0)")
query(
    "receipt_and_latency",
    common,
    "(or (<= now sent) (> pub now) (> receipt now) (< now clk))",
)
query("participation", common, "(or (> (* 10 q) ds) (> (* 10 q) da))")
query("slot_cap", buy, "(> (+ slots 1) 4)")
query("cutoff", buy, "(>= (+ now 300000000000) finish)")
query(
    "terminal",
    finish,
    "(or (> shares 0) (> pending 0) (> reserved 0) (distinct terminal finish))",
)
query(
    "conservation_buy",
    buy,
    "(distinct cash (+ (- cash (* q ask1) fee) (* q ask1) fee))",
)
query(
    "conservation_sell",
    sell,
    "(distinct cash (+ (- (+ cash (* q bid1)) fee) (- (* q bid1)) fee))",
)
query("max_lot", buy, "(>= q 1000)")
query("max_debit", buy, "(> (* q ask1) 5000000000)")
query(
    "max_sale",
    sell | dict(induction="(<= held 999)"),
    " (> (* q bid1) 9223372036854775807)",
)
# The projections follow by nonnegative multiplication from buy guards.
proj = dict(
    req="(<= req 999)",
    q="(> q 0)",
    partial="(<= q req)",
    order="(<= priceTotal limitTotal)",
    slot="(<= limitTotal 5000000000)",
    width="(< widthTotal priceTotal)",
)


def basefee(n, p):
    return f"(+ (* 10000 (div (+ (* {n} 3) 9999) 10000)) (div (+ {p} 19999) 20000))"


paid = basefee("q", "priceTotal")
allow = basefee("req", "limitTotal")
query("price_projection", buy, "(> (* q ask1) (* req ask0))")
query("spread_projection", buy, "(>= (* q (- ask1 bid1)) (* q ask1))")
query("projection_possible", proj, fix=base, answer="sat")
query("base_reservation", proj, f"(> (+ priceTotal {paid}) (+ limitTotal {allow}))")
query(
    "stress_reservation",
    proj,
    f"(> (+ priceTotal (* 2 {paid}) (div (+ widthTotal 1) 2)) (+ limitTotal (* 2 {allow}) (div (+ limitTotal 1) 2)))",
)
query(
    "obsolete_stress_reserve_breaks",
    proj,
    f"(> (+ priceTotal (* 2 {paid}) (div (+ widthTotal 1) 2)) (+ limitTotal (* 2 {allow}) (div (+ limitTotal 3999) 4000)))",
    base | dict(widthTotal=499999990),
    answer="sat",
)
for k, delta in dict(
    stock=dict(symbol=0),
    emptyQueue=dict(duplicate=1),
    unique=dict(held=1),
    slot=dict(slots=4),
    buyRate=dict(buys=40),
    exitRoom=dict(allOrders=116),
    signalDepth=dict(ds=99),
    arrivalDepth=dict(da=99),
    backed=dict(other=1),
    notional=dict(ask0=500000001, bid0=500000000),
    offer=dict(ask1=50000001, cash=500035011),
    spread=dict(bid0=49000000),
    floor=dict(ask0=5000001, bid0=4999999, ask1=5000001, bid1=5000000),
    start=dict(sent=360 * S - 1, waitNs=394000001),
    cutoff=dict(finish=660394000000),
    due=dict(now=360393999999),
    delayed=dict(waitNs=0, now=360 * S, pub=360 * S, receipt=360 * S),
    fresh=dict(pub=359393999999),
    published=dict(receipt=360099999999),
    observed=dict(receipt=360394000001),
    sequence=dict(clk=360394000001),
    uncrossed=dict(bid1=50000000),
).items():
    weaken("buy", buy, k, **delta)
query(
    "cumulative_sale",
    sell,
    "(or (> (* 10 (+ usedSend q)) ds) (> (* 10 (+ usedArrival q)) da))",
)
query("four_attempts", buy, "(< (- 120 (+ allOrders 1)) 4)")
weaken("sell", sell, "rate", allOrders=120)
weaken("sell", sell, "inventory", held=9)
weaken("sell", sell, "bid", bid1=49998999)
weaken("sell", sell, "arrivalDepth", bid1=49999500, usedArrival=1)
weaken("sell", sell, "signalDepth", bid1=49999500, usedSend=1)
weaken(
    "sell",
    sell,
    "backed",
    req=999,
    q=999,
    held=999,
    ds=10000,
    da=10000,
    ask0=10**9,
    ask1=10**9,
    bid0=5000000,
    bid1=5000000,
    fee=497003639500,
    cash=95004478999,
)
weaken("end", finish, "empty", shares=1)
weaken("end", finish, "settled", pending=1)
weaken("end", finish, "released", reserved=1)
weaken("end", finish, "horizon", terminal=12600 * S - 1)
text = pre + "".join(q[2] for q in all_queries)
if D:
    (D / "safety.smt2").write_text(text)
proc = subprocess.run(
    ["z3", "-in"], input=text, text=True, capture_output=True, timeout=45, check=True
)
results = proc.stdout.splitlines()
if len(results) != len(all_queries):
    raise RuntimeError("Unexpected solver output")
observed = [(x[0], x[1], ans) for x, ans in zip(all_queries, results)]
if D:
    (D / "solver.json").write_text(
        json.dumps(dict(base=base, dropped=counterexamples, checks=observed), indent=2)
    )
bad = [k for k in observed if k[1] != k[2]]
if bad:
    raise RuntimeError(bad)
print(
    f"{len(observed)} solver outcomes checked, {len(counterexamples)} independently isolated removed guards"
)
