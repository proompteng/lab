# ALPHA-63 engineering replay

The [original preregistration](preregistration.json), [receipt](receipt.json), and private artifacts are immutable. Their verdict remains `NO_PROMOTION`. This replay tests the execution gap in the original L4 run, not a new choice of alpha arm.

## Fixed inputs and decisions

- Use the original development array members byte for byte. LZMA changes the transport archive, not the arrays. Bind both panel digests and the replay source commit before allocating Colab.
- Keep the three arms, ten seeds, feature and target definitions, loss terms, dated expanding populations, holdout boundary, and gate thresholds. Keep the original cohort and all matched allocator controls. Do not use this repeat as independent evidence for promotion or to tune the model.
- Select an optimizer trajectory batch by the bound `execution_plan`. Try 96, 48, 16, then 2. Use the first finite measured optimizer trial for which the eight-step minimum and calibrated budget fit the 20–32 minute training window and at most 80% of device memory. This performance-only calibration amends the original fixed batch of two. Do not inspect portfolio results to choose the batch.
- Perform the FP64 reference check before training. A mismatch above `1e-12`, a change in cash decisions, or a hard constraint violation fails the replay. Compile and evaluate the same book on CUDA with the existing constraint basis, caps, and repair limits. Make the projection size identical for the full and truncated prefix without reading beyond the prefix.

## Live evidence

Train the original causal checkpoint populations without interleaving forecast, stress, or bootstrap replays. Record the full elapsed window, the sum of CUDA event times, and the device utilization series separately. Record Tensor Core kernel names and distinguish GPU engine busy time from hardware tensor pipe activity. Neither CUDA elapsed time nor a short trace by itself proves sustained Tensor Core saturation.

Collect Nsight Systems hardware samples at 10 Hz between explicit original-fit markers. Count only consecutive complete minutes with at least 90% mean exclusive Tensor Active and at least eight valid samples in every second. Require at least 20 consecutive minutes within the registered training window. A missing counter or a mixed Tensor Active / FP16 Active counter is not proof of saturation.

Do not replace the original negative result. Record any new run as a separate immutable engineering receipt, with the full canonical and matched allocator results, the exact pre-execution input digest, and the owned Colab teardown witness.
