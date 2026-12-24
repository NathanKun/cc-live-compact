# What the upstreams added since this port, and what became of it

The port was made on 2026-11-17 from pi-live-compact 0.1.4 and dsh-live-compact
1.1.12. This page covers pi 0.1.5 – 0.1.8 (2026-12-09) and dsh 1.1.13 – 1.2.4
(2026-12-24), and is what 0.4.0 was planned from.

## Penro Loop (dsh 1.2.0 – 1.2.4)

[Penro Loop](https://github.com/muzhi-xie/penro-loop) by Xiangjin Xie
([arXiv:2612.27532](https://arxiv.org/abs/2612.27532), Apache-2.0) keeps a
session going with three layers. dsh 1.2.0 merged them around the local cut it
already had.

| Layer | What it does | Here |
|---|---|---|
| Ingress offload | A long tool result is archived before it is first sent; the model gets a preview and a way back. | `hooks/ingress.ts`, on `session.append` |
| Local cut | Long results of finished rounds become cards. | was here; reworked in `hooks/plan.ts` |
| Stage fold | The model replaces a finished stage with its own summary. A directory points back into the archive. | `hooks/fold.ts`, `hooks/archive.ts` |
| Policy | Ski rental over prompt-cache prices: a fold is offered once carrying the history has cost what folding would. | `hooks/policy.ts` |
| `live_compact_context` | One tool with `read`, `find` and `fold`. | `hooks/session.ts` |

Later fixes that came along:

| dsh | Change | Here |
|---|---|---|
| 1.2.2 | 1–8 folds per call; work and summaries chosen in unbroken order; the message names the group left out | yes |
| 1.2.2 | Paths with non-Latin letters count as files; the archive's own do not | yes |
| 1.2.3 | Ranges that cannot save enough are not offered; the refusal names the group in the way | yes |
| 1.2.3 | `fold:index` and a layered directory; forks find their parent's archives | yes, through the paths the conversation itself names |
| 1.2.3 | Folds together may not bring an older, unfinished to-do list back | yes |
| 1.2.3 | A repeated call id never opens onto another call's text | yes: the second original is not archived, so it stays whole |
| 1.2.3 | `turnEndMinGain` | yes |
| 1.2.3 | Statistics on what cuts cost (`stats --review`, `economics`) | yes, as `/live-compact`, from the session's real usage |
| 1.2.4 | Folding pauses after two refusals in a turn, or when the archive will not take it | yes |
| 1.2.4 | A grant covers only the ranges listed, and host notices do not void it | yes |

## The local cut (pi 0.1.5 – 0.1.8, dsh 1.1.13 – 1.1.23)

| Version | Change | Here |
|---|---|---|
| pi 0.1.8 | The current task is guarded until the conversation nears the gate, then all but the newest three rounds may go | yes |
| pi 0.1.8 | A finished task is cleared in one batch, so the cache breaks once and not twice | yes; this changes the default of `keepRounds` |
| pi 0.1.7 | No backup, no cut | was here |
| pi 0.1.7 | Excerpts never split a surrogate pair | yes |
| pi 0.1.7 | Faster token estimate | yes |
| pi 0.1.7 | Recall with a text pattern | yes, `query` |
| pi 0.1.5, dsh 1.1.15 | `keepTokens`; a cut saves at least 200 tokens; opt-in excerpts of long failures | yes |
| pi 0.1.5, 0.1.6 | A card the host does not keep is retried, not for ever; one turn of rest after the engine's own compaction | yes |
| dsh 1.1.13 | Notices the host files under the person's name are not a new task | yes; `/compact` rows were being counted as prompts here |
| dsh 1.1.15 | A response cut off at its output limit is continued before anything is cut | yes |

## Not ported, and why

| Upstream | Why not |
|---|---|
| Cuts and folds in the middle of a turn (dsh 1.1.20, 1.2.0) | This host rewrites history only between turns. A fold is checked and archived when the model submits it, and lands when the turn ends. |
| `appendOnlyReasoningGuard` (1.2.4) | It stops all cuts on models that sign their reasoning. The transcripts on the machine this was written on hold dozens of cuts on `claude-opus-5-6` and no signature error: the engine deals with it. |
| `engineMode` local / cloud (1.2.4) | It guesses from a proxy's cache counters what a cut costs. Here that is measured after every cut. |
| "Fold must be called alone", one retry on a grant (1.2.1, 1.2.2) | Both protect a rewrite that happens mid-turn. |
| Summary-request trimming, overflow retry, model-switch routing (1.1.21 – 1.2.4) | The engine's summarizer is not replaced here. |
| `firstStepPrefix` (1.2.2) | The host owns the order of the prompt. |
| Preset takeover, PTC, Electron and Cordis layouts, `repair-v4`, Windows ACLs, worker pools, standing down for other engines | Particular to DSH. |
| Quotas and rotation for the archive (pi 0.1.5, dsh 1.2.x) | The plugin API cannot delete files. |
| Cards that leave the archive's path out (pi 0.1.7) | The path on the card is how a fork finds the original. |
| Paper and experimental presets | One policy, the upstream default, is enough to maintain. |

## How the port was done

1. Bring the local cut level with both upstreams, tests first.
2. Port the policy as it is, and compare it with the original.
3. Put archive, pager and previews on the host's own hooks.
4. Add the stage fold, applied at the end of the turn.
5. Measure on real transcripts what a cut costs here, and give the person a way
   to see it and act on it: `/live-compact` and `cutTiming`.

The policy was compared with dsh's `penro-policy.js` over 1,500 random sessions,
180,000 decisions in all, through every mode it has: no difference (0.4.0).

0.6.0 departs from it on purpose. The price list and everything that depended on the
model's name are gone: the `cliff` mode for models that charge more past a prompt
size, the doubled bar for small models, and the learned share of the prompt a cut
re-sends. One set of price ratios serves every model.

Four things are not in either upstream: `cutTiming: economic`, shell commands that
only print a file being treated as a read, from 0.5.0 standing in for the engine's
own summary (`takeover`), and from 0.6.0 a starting size that follows the engine's.
