"""Run the formal Bayn gates against the fixed ALPHA-44 development cohort."""

import argparse
from pathlib import Path

from bayn_research.experiments.alpha42_formal import register
from bayn_research.experiments.alpha44_protocol import ARMS, EXPERIMENT

COHORT = "alpha44-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(ARMS) + 1))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("register",))
    parser.add_argument("registry", type=Path)
    args = parser.parse_args()
    register(args.registry.resolve(), cohort_id=COHORT, member_ids=MEMBER_IDS)


if __name__ == "__main__":
    main()
