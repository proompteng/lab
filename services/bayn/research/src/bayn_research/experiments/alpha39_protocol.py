"""ALPHA-39's frozen trial family shared by the GPU and formal runners."""

from itertools import product

EXPERIMENT = "ALPHA-39"
HYPOTHESIS = (
    "PIT filing displacement and linked XBRL surprises with covariance-aware turnover control add net log growth "
    "to B0 and Macro V3."
)
MODELS = ("nlp_displacement_only", "xbrl_plus_nlp_linear", "xbrl_plus_nlp_gat_end2end")
OPTIMIZERS = ("rank_neutral", "lw_cov_l1_admm")
CADENCES = (63, 126)
PRIMARY = (2, 1, 63)
TRIALS = tuple(product(range(len(MODELS)), range(len(OPTIMIZERS)), CADENCES))
PHASES = 42
COSTS = (0, 2, 5, 10, 15)


def trial_id(trial: tuple[int, int, int]) -> str:
    model, optimizer, cadence = trial
    return f"{MODELS[model]}/{OPTIMIZERS[optimizer]}/R{cadence}"
