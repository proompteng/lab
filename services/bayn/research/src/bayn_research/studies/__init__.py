"""Self-contained per-study Python packages for new Bayn ML research studies.

Place new study-specific code under ``bayn_research.studies.<study_id>`` (for example,
``bayn_research/studies/alpha66/``) and reuse shared primitives from ``data/``, ``kernels/``,
``models/``, ``validation/``, ``playground/``, and ``experiments/{layout,ledger,store,ontology_bridge}``
instead of adding flat study scripts to ``bayn_research/experiments/`` or ``bayn_research/models/``.
"""
