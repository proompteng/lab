# ALPHA-39 Colab conformance

**Not evaluated.** The first Colab session finished full-corpus encoder inference. The portfolio run stopped
at the first GAT refit. Colab did not allocate a GPU for the corrected rerun. The 12 portfolio trials, canonical
evaluation, 20,000-draw bootstrap, Recursive Discovery, and Shadow Meta-Allocator have no measured results.
This is a conformance receipt, not an ALPHA-39 performance or promotion decision.

## Verified development inputs

The stock-only SIP export has all 138 registered SP100-plus US equities and 2,012 sessions from 2016-01-04
through 2023-12-29. B0 and Macro V3 are benchmark return streams, not additional portfolio instruments.
No crypto rows entered the pack, no sealed tape was opened, and sealed looks remain zero.

The SEC collector returned **5,955 of 5,955 filings** with zero ingestion errors: 1,488 10-Ks and 4,467 10-Qs.
The latest filed date was 2023-12-21. The pack has 5,154 Risk Factors samples, 5,650 MD&A samples, and 1,384
annual Business samples. The 188 filings without either comparison section have a labelled body sample.
It contains 117 commercial issuer references from 25 reporting issuers. These are text co-mentions, not
verified customer or supplier agreements. The 113,803 admitted XBRL facts were used to construct filed-date
quality features, not to backfill any fiscal period.

| Verified input                      | Value                                                            |
| ----------------------------------- | ---------------------------------------------------------------- |
| Compact transfer bytes              | 6,967,265                                                        |
| Compact transfer SHA-256            | 67524a5c75bd49f8a4c6597a6a17cc901881d72e5dffa56d40ed2e31c20dfb3b |
| Stock-only market export SHA-256    | 07eb3c9aa24df9922ec7c23851d50ec6cdd3896a99fe714374d1022e87503159 |
| Registered ticker-to-sector SHA-256 | 3409f8ed59783456ee48a00b2c3cbecbb0f5c76dc286560419080413a0de147c |

## What ran on Colab

H100 standard, G4 standard, and both A100 shapes returned `FAILED_PRECONDITION`. The L4 fallback reported
23,659,151,360 bytes of VRAM, PyTorch `2.14.1+cu130`, CUDA `13.0`, and native BF16. It had a 60-minute lease;
the source and development pack were transferred in 184,320-byte chunks with a five-second pause every six
execute calls. The session ran the pinned ModernBERT-base and FinBERT encoders across all 5,955 filings.
The encoder stage exited successfully only after re-encoding a filing shock and matching the earlier issuer
vectors and sentiment bit for bit. This does not establish GAT or optimizer parity.

The next stage hit a 126-versus-128 row dimension error. The final 16-session prediction batch was not clipped
to the end of the refit. The focused regression reproduced that error and passed after the fix. The first session
and runtime were torn down, and a fresh scoped inventory returned an empty list. No scoring checkpoint or
timing receipt was read back from that run.

In the corrected attempt, H100 standard, G4 standard, A100 high-memory, A100 standard, L4 standard, and T4
high-memory all returned `FAILED_PRECONDITION`. No workload or CPU fallback ran, and the scoped inventory
was empty. Eligibility in `list_runtime_specs` did not imply successful allocation. The original high-memory
objective still needs an actual slot on the authorized bridge.

## Evidence

The [preregistration](alpha39-preregistration.md) freezes the full family, not an encoder-only variant.
The initial encoder source was `460ba7ab927c817c32d8b02f91eb7286e85e6685`; the corrected allocation attempt
was registered at `d3ddca2c26454cf1f370eed2079e456ff37c7db0` against the same input hash. Both private copies of the
conformance metadata passed authenticated SHA-256 readback:

- `s3://agents-artifacts/bayn-research-results/ALPHA-39/0e1e4ab19ffd607e2b0728a4f9ad75fe565b93f2345fcb3e2f9c1fab7fb69602.json`
- `s3://agents-artifacts/bayn-research-experiments/alpha39/0e1e4ab19ffd607e2b0728a4f9ad75fe565b93f2345fcb3e2f9c1fab7fb69602.json`

The Auto Ontology catalog reported readiness, but the offline research aggregate query timed out. The
[ontology delta](alpha39-colab-conformance-ontology-delta.json) proposes the verified conformance rules, not a
live catalog change. The experiment writer was not advertised. No performance row, checkpoint, or model
weights were published. See the [reproduction commands](../../README.md#reproduce-alpha-39-on-colab) to continue
with the complete registered workload.
