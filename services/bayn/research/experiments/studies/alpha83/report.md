# ALPHA-83 pullback entry admission

The frozen pullback rule produced zero modeled entries on December 26–29, 2023. Among 286 directional
signals, two had a feasible cent-level entry interval. Neither reached a fresh executable ask in
the 45-second waiting window under either the three- or six-second decision delay.

The reward-to-risk ceiling was the binding cap for 278 excluded signals. For 170 of those, the
required entry price was below the floor set by the 20-basis-point discount. For 103, the required price would
have left the stop closer than the minimum risk distance. Five were constrained by the maximum
target distance. Five other directional opportunities lacked enough fresh prior quotes, and one
failed a different interval constraint. These are exclusive counts from the independent exact-ratio
admission check.

The candidate triggers one marketable IOC after a quote satisfies the prior price bounds and requires executable displayed depth at the next sample. The November study motivates testing that execution gate before scoring the directional forecast. The September futures study motivates modeling individual order timing and keeping fill assumptions explicit. [Execution-aware labeling](https://arxiv.org/abs/2611.20348) · [Order-level passive execution](https://arxiv.org/abs/2609.18019)

The four date-blocked development sessions use archived SIP quotes, with 4,338,238 new SIP prints
verified across 112 complete source windows. Raw data and reproducibility evidence are in the
existing private artifact bucket. The study uses no sealed holdout sessions and no native JEV
judgments. Zero eligible entries cannot demonstrate a net-value or turnover improvement.

**No promotion.** Colab rejected all seven eligible GPU configurations for lack of capacity.
The fixed-exit P&L controls did not run. The runtime inventory was empty after cleanup.
