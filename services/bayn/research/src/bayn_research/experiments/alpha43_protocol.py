"""Fixed ALPHA-43 family, primary and evaluation calendar."""

from __future__ import annotations

from dataclasses import dataclass

EXPERIMENT = "ALPHA-43"
HYPOTHESIS = "Concentration and netting of four distinct equity signal pillars improve net risk-adjusted returns."
FIT_START = 252
# 252 eligible warmup signal sessions, two sessions to mature the last label, then the purge.
EVAL_START = 526
PURGE = 20
EMBARGO = 5
COSTS = (0, 2, 5, 10, 15)
CAP = 0.045
VOL_TARGET = 0.09
ENCODER_PRECISIONS = ("bfloat16", "float32")


def encoder_precision(accelerator: str, native_bf16: bool) -> str | None:
    if accelerator in ("H100", "G4", "A100", "L4") and native_bf16:
        return "bfloat16"
    if accelerator == "T4" and not native_bf16:
        return "float32"
    return None


@dataclass(frozen=True)
class Arm:
    k: int
    cadence: int
    tranches: int
    weighting: str

    @property
    def step(self) -> int:
        return self.cadence // self.tranches

    @property
    def name(self) -> str:
        return f"K{self.k}-R{self.cadence}-T{self.tranches}-{self.weighting}"


# A balanced fractional factorial. Each K has two settings per blend; each cadence appears four times.
TRIALS = (
    Arm(15, 42, 3, "precision"),
    Arm(15, 63, 3, "precision"),
    Arm(15, 42, 3, "ridge"),
    Arm(15, 126, 6, "ridge"),
    Arm(20, 63, 3, "precision"),
    Arm(20, 126, 6, "precision"),
    Arm(20, 42, 3, "ridge"),
    Arm(20, 63, 3, "ridge"),
    Arm(25, 42, 3, "precision"),
    Arm(25, 126, 6, "precision"),
    Arm(25, 63, 3, "ridge"),
    Arm(25, 126, 6, "ridge"),
)
PRIMARY = TRIALS[4]
