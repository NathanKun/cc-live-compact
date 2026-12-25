# cc-live-compact

Keep long sessions small without losing what was in them.

Long sessions fill up with command output, file reads and tool results. The
engine's own compaction answers that by asking a model for a summary of
everything — an expensive call that rewrites the conversation. This mod works
in three smaller steps instead, and keeps every original on disk:

| | What happens | When | Breaks the prompt cache |
|---|---|---|---|
| **Preview** (off by default) | A long tool result is archived and the model gets its beginning, its first error and its end | as it arrives, before it is first sent | no |
| **Cut** | Long results of finished rounds become short cards | after a turn, once the conversation is large | yes |
| **Fold** | The model replaces a finished stage with a summary of its own | offered during a turn, applied when it ends | yes |

When the engine is about to summarize the conversation anyway, in the middle of a
turn or not, the mod puts its cuts and waiting folds in place first, and the
summary is made only if that is not enough. See *In place of the engine's summary*.

The model opens any original again, page by page, with the
`live_compact_context` tool. `/live-compact` shows what the mod did in this
session and how much smaller that really made the requests.

What it does never depends on which model is running, only on the size of the
conversation and on the size the engine summarizes at. Change the context size and
the mod moves along.

A port of [pi-live-compact](https://github.com/MerkyorLynn/pi-live-compact)
and [dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact)
to Claude Code, level with pi 0.1.8 and dsh 1.2.4. Previews and folds are
[Penro Loop](https://github.com/muzhi-xie/penro-loop) by Xiangjin Xie, by way of
dsh. [docs/upstream-2026-12.md](docs/upstream-2026-12.md) lists what was taken
over, what was not, and why.

> **The defaults are set for few whole-conversation summaries and few rewrites**,
> not for the lowest bill. [What a cut costs](#what-a-cut-costs) has the figures;
> [Which settings matter](#which-settings-matter) says what each setting changed.

## What it does and does not do

- **The task at hand is left alone.** Nothing the current prompt opened is cut at
  the end of a turn: the next prompt may well go on with it. Only when the engine is
  about to summarize are its oldest results cut as well, no more of them than it
  takes to make room, and never the newest three rounds.
  (With `takeover` or the engine's automatic compaction off that cut never comes, so
  there the end of a turn may touch the task at hand once there is little room left.)
  Of finished tasks the newest three rounds stay too; the rest goes from the oldest
  on, in one batch, and only until there is room again. Where nobody has
  typed a prompt — a session opened with a skill, or going on by itself after a
  summary — everything counts as the task at hand.
- **Only the tail is rebuilt.** Every message before the cut keeps the
  engine's own handle, so it is sent byte for byte as before. Whether the prompt
  cache then reads it again is up to the provider — see *What a cut costs*.
- **Cards and previews need no model call.** They are text produced locally. A
  fold is written by the model in the turn it is working on anyway.
- **The original is kept first.** Each one is written to
  `~/.claude/live-compact/shadow/<session>/<call-id>.json` before anything
  stands in its place, as a record: `toolUseId`, `tool`, `chars`, the SHA-256 of
  the text, and the text itself. The shape is pi-live-compact's, so its shadows
  read the same way. If the record does not read back as exactly this text, the
  result stays. A fold is kept the same way, as `fold-<id>.json`.
- **Failures are kept.** A result that reported an error keeps its full
  diagnostics, unless `cutFailed` asks for excerpts. A row holding a result with
  an image or a document is never rebuilt — not just that result, because the
  engine rebuilds a row from its text blocks alone and the image would go with
  it.
- **What you said is kept as you said it.** Your answers to a question or a plan
  and the reasons you gave for refusing a call are results too; they are neither
  cut nor folded. Hosts word a refusal differently and some pass on the bare reason,
  so a short error that has nothing of a failure about it counts as one. Reports of
  other agents and results of skills are not cut either: they are rare and dear to
  get again. What the web said is only cut when the engine is about to summarize.
  Nor is a result the model has not read yet cut. See also *What travels with a
  result*.
- **It is not a substitute for compaction.** A `/compact` you type goes to the
  summarizer, untouched. At the engine's own threshold this mod answers only when
  it can take at least a tenth off the conversation; otherwise the summary is made.

## Previews on arrival

Off by default: `ingressOffload` turns them on. They keep the most out of the
prompt, but the model then sees part of a result where it asked for all of it.

A result that goes through the prompt in full is paid for on every request that
follows. One that never enters it is not, and nothing has to be rewritten later.

A result is previewed when it is larger than a threshold that weighs carrying it
against a trip back to the archive: 1,300 tokens at most sizes, more
when the session has shown that it keeps opening originals again. What the model
asked to *read* arrives whole up to 12,000 tokens: `Read`, `WebFetch`, and shell
commands that only print files (`cat`, `sed -n`, `git diff`). Failures arrive
whole up to 8,000. Edits, to-do lists, other agents' reports, what a person said and
anything read from the archive are never touched, and neither is a subagent's work.

```
ok 1 suite 0 case finished in 0 ms
…
[first error @ line 411] error TS2345: Argument of type string
[omitted lines 31–605, edges may be clipped]
…
ok 640 suite 0 case finished in 39 ms
[live-compact-preview:toolu_01Xy] Preview of 640 lines / ~6013 tokens; ~5289 left out. Full original kept as JSON at ~/.claude/live-compact/shadow/<session>/toolu_01Xy.json; …
```

JSON and NDJSON are shown by their keys, length, first and last record.

A host that gives plugins no tool of their own gets no previews and no folds:
the model could not open what was left out.

## Stage folds

During a turn the mod adds up what re-reading the finished part of the
conversation has cost. Once that reaches the price of folding it, a notice travels
with the next tool result. It also goes out once a turn from 80% of the engine's count
on, for finished work alone, and when the conversation nears the engine's own summary
(that 80%, with `takeover` off), then for older parts of the running task as well. It
lists the ranges that may go and asks for a summary of each:

```
<live_compact_notice>
Finished ranges you may fold into a summary of your own:
- r0001..r0015 (48104 tokens, work: Bash npm test -- parser 0)
…
```

The model may ignore it. If it answers, the ranges are archived at once and are
replaced when the turn ends — this host rewrites history only between turns. What
stands in their place is the model's summary, a directory of the archived lines
(`fold:<id>#L195-L380`), and the path of the original. Your own messages are
never folded, and neither are your answers to a question, a plan or a permission
prompt, a call without its result, a row with an image or the current to-do list.
What you typed while the model was working stays beside the summary, word for
word. Several summaries can later be folded into one. A failed result is no exception:
no cut touches it, but it goes with the stage it belongs to, and its text can be read
in the archive.

A summary of a sentence or two is enough; one of a few words for a stage of 20,000
tokens or more is sent back. At most two notices go out in a turn. After two refused submissions in a turn, or
three in a row, folding pauses.

## What a cut costs

A cut changes text in the middle of the conversation, and everything after it has
to be sent again at the price of a cache write. That can cost more than the cut
saves. Measured over 271 cuts in the transcripts of one machine, on this host:

| Model | Cuts | Median context | Median saved | Prompt read from cache right after |
|---|---|---|---|---|
| `claude-opus-5-6` | 49 | 200,889 → 162,974 | 26,235 | 19% |
| `claude-opus-5.5` through a gateway | 21 | | | 51% |
| `deepseek-v4.1-flash` variants | most of the rest | | 2,500 – 3,500 | 53 – 87% |

On Opus 5.6 only the system prompt was read back; the whole conversation was
written to the cache again. The likely reason is that Anthropic's cache looks for
an earlier entry only some twenty blocks back from each breakpoint, and a cut
lands further away than that. This is an inference; the 19% is not.

At list price that is roughly $1.00 to re-send the conversation, against some
$0.05 saved in the ten requests until the next cut (medians). A flat-rate plan is
not billed this way, but its limits are likely to feel the same tokens.

There is a second price on Claude models. Rewriting the history invalidates the
signed reasoning in it, and the engine then sends the conversation without the
reasoning kept so far: over 175 cuts, a median 14,400 tokens beyond what the cards
saved. So a cut made early gives up something the model may still need, and gets
little for it. That is why nothing happens before the conversation is large, and
why folds wait for the end of the turn.

`cutTiming: economic` goes further and waits until what the results have cost to
carry reaches the price of taking them out, or the conversation reaches 80% of the
count the engine summarizes at.

The prices behind that rule, and behind the offer of a fold, are one fixed set of
ratios for every model: a token written to the cache counts 40 times, a token of
output 100 times one read from the cache, and a rewrite is taken to send 80% of the
conversation again. They are those of Opus 5.6 here. Where the cache reads up to
the edit again, as on DeepSeek, a fold would pay earlier than the mod asks for one.

### What was really saved

The line the host prints after a cut, such as `174.6k → 69.9k tokens`, overstates
it. Its first figure is the whole request; the second appears to count the text of
the conversation alone, without the system prompt, the tools and what else goes
along (inferred from the numbers, not documented). The request after that cut held
147.1K. Over 106 earlier cuts on Claude the line claimed a median 129K, and the
requests showed 26K.

`/live-compact` therefore prints the sizes of the requests before and after the
last rewrite, and the sum over all of them. New messages are included, so a long
prompt after a cut makes it look smaller than it was.

## Settings

All of them are rows in `/config`.

| Setting | Default | |
|---|---|---|
| `enabled` | on | The whole mod |
| `minTokens` | empty | Below this conversation size nothing is cut or folded. Empty, or too large for the context in use: cuts start at 70% of the count the engine summarizes at (55% with `takeover` off), folds at 55% |
| `bigGate` | empty | From this size on the end of a turn is left alone. Empty: never |
| `ingressOffload` | off | Preview long results on arrival |
| `ingressMinTokens` | 0 | Never preview below this size; 0 leaves it to the policy |
| `localCut` | on | Cut finished results |
| `cutTiming` | `eager` | `eager`: after every turn with something to cut; `economic`: once it pays |
| `takeover` | on | Cut in place of the engine's summary, when that takes at least a tenth off and leaves room to go on |
| `turnEndMinGain` | empty | Least a cut at the end of a turn must save in all. Empty: 3% of the conversation; 0: anything |
| `keepRounds` | 3 | Newest finished rounds kept; 0 keeps none once their task is over |
| `keepTokens` | 0 | Most tokens those rounds may hold; the newest always stays |
| `chunkMin` | 1,000 | Smallest result worth a card |
| `pointerTokens` | 32,000 | Size at which a card keeps two lines at each end |
| `cutFailed` | off | Excerpt failures of 4,000 tokens or more |
| `stageFold` | on | Offer folds to the model |
| `foldConservatism` | `standard` | How many times over a fold must pay: `standard` (once), `light` (twice, with longer instructions) or a number |

`localCut` off and `ingressOffload` on is Penro Loop as published. For the behaviour
of 0.3, set `minTokens` to 20,000 and `turnEndMinGain` to 0, and turn `stageFold`
and `takeover` off. The model can open cut originals as long as `enabled` is on; without
it the path on the card still leads to them.

### Which settings matter

235 sessions of one machine, 53,000 requests, replayed with the engine summarizing
at 367,000 tokens (2026-12-24). Folds were not part of it, and the model is taken to
behave the same whatever was cut, so read the figures against one another:

| | Whole-conversation summaries | Rewrites |
|---|---|---|
| without the mod | 357 | 0 |
| cutting from 20,000 tokens on, as before 0.6 | 337 | 551 |
| starting at 55% (200,000) | 338 | 392 |
| and standing in at the threshold, bar at a tenth | 317 | 451 |

- **The context size matters most.** Summarizing at 500,000 instead leaves 191 with
  the mod and 230 without, at 800,000 95 and 115. Whether answers stay as good in a
  longer conversation was not measured.
- Starting late costs no summary. With the takeover on, starting at 55%, at 70% or
  only at the threshold came to 352, 352 and 353 summaries, and the later start cut
  less (240 sessions, 2026-12-25, as in the next two points).
- Not stopping at 80%: 348 summaries instead of 352, and 359 instead of 372 with the
  takeover off. Summarizing at 967,000 it is 76 instead of 82.
- Every rewrite also drops the reasoning the model still held, so one that frees next
  to nothing is a poor trade. Asking for 3% of the conversation instead of anything
  halved the rewrites (459 to 209) and kept a third of that reasoning, for 346
  summaries instead of 338 (238 sessions, 2026-12-25).
- Never touching the task at hand at the end of a turn costs nothing: 347 summaries
  instead of 346 (239 sessions, 2026-12-25). The cut at the threshold makes up for it.
  Sparing web results and sessions without a prompt as well cost five more.
- Stopping at 55% at the end of a turn instead of cutting all that is finished costs
  none. All in all it is 347 now, against 386 without the mod (1,322 against 1,390
  when summarizing at 167,000, 77 against 94 at 967,000).
- `keepRounds` at 3 or 10 and previews on or off moved the count by 1 – 3%.
- About 1% of what was cut was asked for again within forty requests.

## When it acts

- Cuts start at **70%** of the count the engine summarizes at, folds are offered from
  **55%** on, so both move when you change the context size. With `takeover` off cuts
  start at 55% too: a single turn may then use up the rest. `minTokens` sets one
  number for both, and does not move. On a host that reports no window it is 20,000.
  Previews do not wait for a size.
- A cut takes the oldest results first and stops at **55%**, or as far below another
  start in proportion. The rest stays whole, to be used without being fetched again.
  The reasoning a rewrite drops counts towards that: it is what the engine says the
  messages hold beyond the rows. Being an estimate, it never stands for all of a cut:
  a takeover takes at least 30% and the end of a turn 15%, if there is that much.
- From the start on it cuts whenever there is enough to cut, right up to the engine's own
  summary. 0.6.0 stood down at 80%, since a summary would soon undo the cut; going on
  spares more summaries (see *Which settings matter*). `bigGate` brings such a limit
  back.
- The count comes from the engine (`autoCompactThreshold`, read from a local
  `breakdown: "summary"`); without one, 70% of the window counts as near.
- **The reported count is not always where the host summarizes.** A host compacts at
  a share of the context limit it is configured with. It read 351,000 here while the
  host fired at 222,206 (`trigger: "auto"`, 25.9 s, 222,206 → 13,440), and 479,000
  against a fire point of 70% × 512k = 358,400. So the first time the engine fires
  short of its report the mod notes the size, and the rest of the session goes by
  it, until the report changes or the conversation grows past it unharmed. That
  first time the takeover still works: what it cuts down to is measured by the size
  the engine fired at.
- **With automatic compaction switched off** nothing else makes room. The mod then
  counts up to the end of the window, starts at 55% of it, and says so in the notice
  and in `/live-compact`.
- When the host answers with the session's own rows and they are big enough to
  be the conversation, a turn with nothing old enough to cut is passed over
  without asking. The `Not compacted · …` line only appears when the mod asked
  and the hook found nothing.
- What there is to cut has to add up to 3% of the conversation (`turnEndMinGain`),
  unless a fold is waiting: then the history is rewritten anyway.
- The originals are written before it asks. While none can be kept, as on a full
  disk, it does not ask, and `/live-compact` says why.
- Otherwise it asks on a cadence kept on disk: one turn after a cut landed, and
  one after an ask that found nothing (the counter stands at 2 either way). The
  file is
  `~/.claude/live-compact/state/<session>.json` because this host may run each
  turn in a fresh process (`--resume … --fork-session`), so a counter held in a
  module variable would reset every turn and the mod would ask every turn.
- A history that already breaks tool pairing is passed over without an ask: the
  hook would refuse the cut anyway, and the only thing the person would read is
  a `Not compacted · …` line nothing in the mod can fix.
- The first turn after the engine summarized the conversation is passed over: a
  cut then would break the cache the summary has only just written.
- A turn whose last response was cut off at its output limit is passed over too,
  because the host is about to continue it.
- Folds the model wrote during the turn are applied at once, without waiting for
  the cadence.
- A card the host does not keep is tried again twice, then its result is left
  alone.
- A result smaller than `chunkMin` (default 1,000 tokens) is not worth a card.
- A single result over `pointerTokens` (default 32,000) becomes a pointer
  alone, since a tail excerpt of it would be noise. Whether any single result
  can get that large here is a separate question — see *Where the pointer band
  actually is*.

- After a turn that was interrupted, failed or cut off at its output limit it does
  not cut, also when such a turn slips in between its ask and the compaction. Folds
  then wait for the next turn that ends well.

### In place of the engine's summary

At its threshold the engine replaces the conversation with a summary, often in the
middle of a turn. Folds accepted in that turn used to be lost with everything else:
on the machine this was written on, 27 of 305 automatic summaries threw away
folds the model had already written (2026-12-24). They stood for about 2M tokens of
originals; the texts themselves were short, some 700 tokens each time.

Now the mod answers first. It puts the waiting folds in place and cuts finished
results, the task at hand included, from the oldest on until the conversation is back
at 55% of the size it fired at; the newest three rounds always stay. What the end of a
turn had spared, such as web results, is looked at again. Replayed,
stopping there costs no summary. The cut stands only when it takes **at least a
tenth** off, counted from what the conversation really holds, and leaves it under 95%
of the threshold; otherwise the engine makes its summary as before. It also does when
the last such cut was fewer than four responses ago: the engine ends a turn whose
context fills up right after a compaction three times running.

Where the engine prepares its summary ahead of time and cutting is going to be
enough, that preparation is declined, so nobody pays for a summary nobody reads.

A summary goes further than most cuts: over 50 automatic ones on Claude, the request
before held a median 337K tokens and the one after 91K. It also loses more, and
earlier reasoning is dropped either way. The bar only keeps out cuts that would have
the engine back at its threshold at once. It stood at a third in 0.5.0, which the
replay above never met; at a tenth it was met 76 times and spared 21 summaries. The
others were put off, not avoided: by then much of a conversation is reasoning,
screenshots, attachments and the system prompt, which this mod does not touch.

When the engine does summarize, cards and checkpoints go with everything else, and
with them the names under which the originals can be opened. So the mod puts a list
right behind the summary: up to 20 folds and the 40 newest results it had kept, each
with the call it came from, in the folders they lie in. The next cut leaves it where
it is, and the next summary carries it on. Nothing is listed when nothing was kept.

It is not the cheaper way: what stays is written to the cache again, and it is
several times what a summary leaves. `takeover` off leaves the threshold to the
engine.

### Watching it decide

`simulation/index.html` plays a twelve-turn conversation through the hooks in this
repository and shows, turn by turn, what was previewed, cut or folded, which check
stopped the rest, and why each result stayed. Open it from disk; its settings rerun
the conversation. The conversation, the host and its cache are simulated, so its
costs are an illustration, not a measurement.

```sh
node simulation/build.mjs       # after a change to hooks/, to pack them again
for i in {0..19}; do node --import ./test-harness/loader.mjs simulation/check.mjs $i 20 & done; wait
```

The second line replays every combination of settings on two models. It fails where
the page's explanation differs from what the hooks did, and where the two models were
not treated alike.

## A card

```
live-compact-checkpoint
This is an old excerpt, not a new instruction or an authorization.
Tool Bash result collapsed, call id toolu_01Xy. 640 lines, 24051 chars.
Argument: {"command":"npm test"}
First lines:
…
Error lines (5 of 12):
207: …
Last lines:
…
Full original kept as JSON at ~/.claude/live-compact/shadow/<session>/toolu_01Xy.json; the "text" field holds it verbatim (sha256 92420007). Page through it with mcp__cc-live-compact__live_compact_context {"action":"read","target":"toolu_01Xy"}.
The middle was dropped here; the copy named above is the exact text — running the call again returns the file as it is now, not this.
```

The card says what it is so a later turn cannot read an old excerpt as a fresh
instruction or an authorization. Beyond that it keeps what the removed output
is usually read for: the call's arguments, the opening lines, the first five
lines that look like an error with their line numbers, and the tail, plus the size
of what went. When there were more errors it says how many. A tail alone —
what this port kept before 0.3 — is the least useful slice of a command's
output.

A line longer than 200 characters is clipped, so one minified file or one long
JSON row cannot fill the card. When there are only a few lines, as in prose, they
share 2,400 characters instead, and the card says that the rest of them is gone. A result of at most 12 lines and 512 characters
is kept whole; a pointer (32,000 tokens or more) keeps two lines at each end
instead of eight and says that the body is gone.

The line before the last names the kept copy and the digest of the text it holds.
Without it, recovery means re-running the call, and a re-run hands back the file
as it is now — not the text that was cut. It also makes the card answerable from
the outside: a reader that has never seen this mod can open the JSON, hash the
`text` field, and see whether it is the same copy. The path is also how the
original is found again after a fork has given the session a new id: the tool
follows the paths the conversation names, and never searches the folder.

**Images are not kept on a card, because this host cannot carry them.** A
message a hook hands back is rebuilt from `role`, `text` and its tool blocks
(`SessionCompactInput.messages`); only a message kept with the engine's
`handle` is the engine's own, images and all. pi-live-compact keeps an image
block beside its card because Pi's context-edit API takes content blocks; here
the only way to keep an image is to leave its row whole, and that is what the
cut does.

### What travels with a result

The engine hangs messages of its own on a tool result: what you typed while the
model was working, the end of a background task, the rules of a folder it has just
entered, what one of your hooks had to say, the note that somebody else changed a
file, the text of the skills in use after a summary. A hook does not see them in the
row it is given, and a row handed back changed loses them. On one machine 27 of the
113 messages a person had typed in the middle of a turn were lost that way at a
rewrite (2026-12-25).

So the mod reads the list the engine is about to send and puts such messages back
as rows of their own, right after the results they came with. That goes for anything
it does not know, too. Left out is only what the engine sends again by itself (its
lists of tools, skills and agents, the environment) and what was a reminder for the
moment. Beside a fold it keeps your words and what still holds, such as rules, skills
and running tasks; news of the finished stage goes into the archive with it.

A picture cannot be put back, so a result with a picture in it or beside it is never
cut or folded. The same goes where it cannot be told what belongs to whom: with
something loose beside the results of several calls, all of them stay. When the list cannot be read at all, nothing is cut.

## Not asking after a bad turn

A turn that ended on an API error or an interrupt leaves the request that
failed as the conversation. Asking for a cut at that moment rewrites a history
the engine is already rejecting, so the trigger waits for a turn that came back
clean. The hook also answers `{ messages }` without `tokensBefore`/
`tokensAfter`: the engine measures the list it is given, and a hook's own
figures have been seen to land beside that measure rather than in place of it.

A history whose tool pairing is already broken is never rewritten — see
`pairingProblem` in `hooks/plan.ts`. It checks the list going in and the list
coming back and drops the cut when either one would fail the API's rule. What
counts going in is the list the engine sends, not the session's own rows, which
may show a call after its result. A cut cannot repair a broken history, and
rewriting one only buries why the session stopped answering.

That check reads the list at **message** level (`messagesOf`). This host hands
one row per content block: an assistant message making three calls arrives as
three call rows, and its answers as three result rows. A run of rows of one role
is one message, which is the level the API pairs at, and the level the engine
merges to before sending. Read row by row, every parallel call looks unanswered
— and one such row stood the mod down for the rest of that session.

**A repeated call id is not a break.** This host replays a preserved message
past a compaction: the same assistant message lands a second time, at a new
position, with results both times. The check counts calls and answers per id
instead of remembering ids, so a replayed call that is answered again passes,
while a call left unanswered — or a result answering no call before it — is
still caught.

## Judging a cut from the transcript

The transcript is append-only and carries more than one projection of the same
conversation, so several checks that look obvious read wrong. What holds:

- **The saving is the difference between two adjacent requests.**
  `input + cache_read + cache_creation` on the last request before the cut and
  the first one after it. A cut keeps the message count flat, so nothing else
  moves.
- **`compact_boundary` is not a measurement.** Its `preTokens` and `postTokens`
  come from different bases — the whole request on one side, the conversation's
  own rows on the other. Measured on 0.3.5: `137,407 → 43,804` across a cut
  whose real requests went `135,565 → 126,169`. `cumulativeDroppedTokens` is
  not a saving either.
- **`keep` is the one honest number.** It is the length of the list the engine
  really sent: a cut barely moves it, a summarizer resets it, a doubling
  climbs it by the size of the history.
- **A repeated id or a repeated card is not a doubling.** The file is
  append-only, and `api-request-blob` entries hold whole histories that were
  really sent — replays past a compaction included. Count cards in the active
  tail, the `user` rows whose `tool_result` text starts with
  `live-compact-checkpoint`, not across the file.
- **A row's own token estimate leaves thinking out**, so `context − rows` proves
  nothing about a doubling. The row count is not a message count either:
  `$.session.messages()` answers one row per content block, and the projection
  changes after a compaction — 89 rows at one turn and 258 two turns later in
  one session, with the conversation intact.
- **The trigger runs once per user turn, not once per tool round.** It fires at
  `turn.complete`, and the planner only cuts rounds finished before the last
  result-free user row — which at that moment is the prompt the turn started
  from. So the results a turn just produced are never what that turn cuts; they
  become candidates on the next one, unless nothing stands in for the engine's
  summary and there is little room left: then the running task is cut as well. The hook itself runs after the `/compact`
  row has landed, which is a later row, and that is why one cut can take
  several older rounds at once.
- **A turn that was passed over says nothing.** No `Not compacted · …` line
  appears when the mod had no reason to ask, or when it was still waiting out
  its cadence; those lines mean the mod asked and the hook then found nothing.

### The state file is only as durable as the session id

The counter lives in `~/.claude/live-compact/state/<session-id>.json`. A host
that resumes with `--fork-session` hands the next turn a new id, and the file
under the old one is never read again: it keeps whatever it last held, and the
next turn starts from `{ turns: 0, cadence: 1 }`.

Seen once on 0.3.5: turn 1 wrote its counter under one session id, while the cut
and the turns after it ran under a fork with a different one.

**What this costs, and deliberately not fixed.** A new id starts with a cadence of
`CADENCE_FIRST = 1`, not the steady-state 2, so a reset removes a throttle; it does
not add a delay. Totals and sizes start over, so "how many cuts did this
conversation take" has to be put together from several `state/*.json` files, and
what the fold policy had learned is gone. Folds accepted but not yet applied are in
that file too. They are applied when their turn ends, so they are lost only if the
id changes between the two; the ranges then stay whole and can be offered again.

Keying the file to the conversation rather than the engine session would restore
the bookkeeping. It is not done on purpose: it buys continuity only, at the cost
of tying the mod to one host's notion of "conversation". The one case worth
watching is a host that forks on every turn — then `cadence` is 1 forever and the
throttle is gone for real. If the asks look too frequent, compare the
`state/*.json` mtimes against the turns and look for ids that stop growing.

## Checking a running install

These read-only checks answer "is it working, and is it the code I think it
is". All of them were used to follow 0.3.12 on engine 2.1.321 (2026-11-16/17).

### Which code is actually running

The registry says what is installed, not what the process loaded, and a plugin is
read once when the process starts. **A version written to
`~/.claude/plugins/cache/` after the engine process started is not in it.**

```sh
ps -W | grep claude.exe                        # the engine process, and when it started
ls -lt ~/.claude/plugins/cache/*/cc-live-compact/ # the version directory's mtime
```

Seen on 0.3.12: a cut eleven minutes after the install still printed 0.3.11's
card, because that session's process had started a minute and a half *before*
the install. The fix is a restart of the process, not a reinstall.

Whether the source and the running copy have drifted:

```sh
sha256sum hooks/plan.ts ~/.claude/plugins/cache/*/cc-live-compact/*/hooks/plan.ts
```

Equal digests mean the run and the source are the same code.

### What the mod last recorded

```sh
ls -t ~/.claude/live-compact/state/*.json | head -1   # the id in use
cat ~/.claude/live-compact/state/<id>.json
```

| field | means |
|---|---|
| `turns` / `cadence` | countdown to the next ask; the ask happens when `turns >= cadence` |
| `seen.tokens` / `seen.window` | the last reading, straight from the engine |
| `seen.gate` | near the summary: `GATE_SHARE` (80%) of the size the engine summarizes at, or `bigGate` when that is lower |
| `fired` | the size the engine once summarized at, short of its report, and that report |
| `seen.plan.candidates` | finished rounds old enough to cut |
| `seen.plan.beforeFloor` | how many of those sit before the last card and are skipped |
| `seen.plan.floor` | row index of the last card; `-1` means this session has never cut |
| `seen.balance` | with `cutTiming: economic`, what the ready cut would save and re-send, and how much of its price carrying it has already cost (`rent` against `cost`) |
| `folds` | folds accepted and not yet applied |
| `landing` / `misses` | cards the last cut handed over, and how often the host did not keep one |
| `resting` | the engine has just summarized; the next turn is passed over |
| `unsettled` | how the last turn ended, when it was not well: `aborted`, `error` or `max_tokens` |
| `totals` | what `/live-compact` prints |
| `sizes.before` / `sizes.after` | tokens of the requests around the last rewrite, as the engine counted them; `watch` holds the first until the second is seen |
| `policy` | what the fold policy has learned about this session |
| `model` | what answered the last request; sizes on either side of a change of model are not compared |
| `cut.before` / `cut.after` | row counts either side of the last cut — equal means the text was replaced in place, fewer means rows of `/compact` or `/live-compact` were dropped, or stages folded |

The file is written at `turn.complete`, so a reading taken in the middle of a
turn describes the turn *before* it. A cut can land seconds after a sample, which
makes a correct report look one round stale.

### Why a run did nothing

Any of these is normal, and none of them writes a line anywhere:

- no **single** tool result reached `chunkMin` (1,000 tokens) — the round's total
  size is irrelevant, one big result is what pays;
- every candidate sat before `floor`, i.e. in a part already compacted;
- the round belongs to the task still running, or was inside the newest `keepRounds`,
  or nobody has typed a prompt since the last summary;
- with `cutTiming: economic`, the cut would not pay yet;
- `tokens` below the start (`minTokens`, or 70% of the engine's count, 55% with
  `takeover` off), or past a `bigGate` you set;
- the list the engine sends could not be read, or breaks tool pairing (`blocked` says which).

### Checking a card against its copy

The card prints the digest's first eight characters, the character count and the
line count. All three can be recomputed from the shadow:

```sh
python -I - <path under shadow/> <<'PY'
import hashlib, json, sys
d = json.load(open(sys.argv[1], encoding='utf-8'))
t = d['text']
print(d['tool'], d['chars'], len(t), t.count('\n') + 1,
      hashlib.sha256(t.encode()).hexdigest()[:8])
PY
```

### Reconciling every copy against the cards

For each shadow file there should be a `tool_result` whose text starts with
`live-compact-checkpoint` and names the same call id. **Match on the id, not on
the path the card prints.** 0.2.0 through 0.3.7 wrote shadows but did not name
them on the card, so a path-based check reports those cards as missing — it
reported one on 0.3.12 whose card was there all along. Matching on
`call id <id>` found 18 of 18.

### Do not read these as evidence

- **`Compacted` printed by the CLI.** When the hook finds nothing it answers
  `{ skip }` and the command still reports success. A new file under `shadow/`
  plus a changed `cut` is the evidence; the sentence is not.
- **A `/compact` typed by hand with the marker on it.** The mod asks for a
  compaction as `/compact live-compact-cut`, and `session.compact` recognises
  that exact string to stop the summarizer running. Typing it yourself therefore
  reproduces the mod's ask, block included: the CLI prints `Compacted`, nothing
  is summarised, the rows stay where they were. Ask for a plain `/compact` when
  a summary is what you want.
- **A repeated call id or card.** This host replays a preserved message past a
  compaction, so the same call legitimately appears twice, cards included.
- **One id standing in for another.** The conversation the host shows, the engine
  session id (`state/`, `shadow/`, the transcript's own name) and a scheduler's
  target are three different ids, and a `/compact` can change the middle one
  mid-conversation. The state file follows it.

### Who compacted: the transcript says so

When the context drops and it is not obvious why, the transcript answers it. Every
compaction leaves a `system` entry carrying a `compactMetadata` object:

| field | what it tells you |
|---|---|
| `trigger` | `manual` when something ran `/compact`; `auto` when the host fired on its own, whoever answered: `totals.takeovers` in the state file counts this mod's |
| `durationMs` | tens of seconds is a model writing a summary. Tens of milliseconds is this mod at work, or, with `precomputed: true`, a summary the engine had written beforehand |
| `preTokens` / `postTokens` | what each side actually took |
| `cumulativeDroppedTokens` | running total for the session |

Measured across every transcript on one machine, and `trigger` turns out to be
the weaker half of the signal. `manual` is mostly this mod — 60–209 ms, one new
file under `shadow/` each time — but not only: one manual entry ran 43,783 ms and
took 263,005 tokens down to 10,368, which is a model writing a summary for a
`/compact` someone typed. `durationMs` is the field that separates the two; this
mod never spends seconds and never touches assistant prose.

The `auto` entries cluster tightly: 215,000–227,000 tokens in, 10,000–25,000 out,
23–39 seconds of work, with one outlier at 350,619 tokens. One of them cost a
test here — a 33,000-token probe read at 09:39 was gone from the rebuilt history
at 09:40:25, so its card never appeared; the copy read after the summary survived
to be cut.

The number worth tuning against: the host summarises at roughly 220,000 tokens.
This mod starts at 335,300 on that machine, 70% of the 479,000 tokens the engine
reports, so the host gets there first. The takeover answers then, the mod notes the
size, and for the rest of the session it starts at 70% of that.

```sh
python -I -c "
import json,glob,os
for p in glob.glob(os.path.expanduser('~/.claude/projects/*/*.jsonl')):
    for line in open(p,encoding='utf-8',errors='replace'):
        if 'compactMetadata' not in line: continue
        m = json.loads(line).get('compactMetadata')
        if not m: continue
        print(m['trigger'], m['preTokens'], '->', m['postTokens'], str(m.get('durationMs'))+'ms')
"
```

### What a cut cannot reach

Only tool results are replaced. Assistant prose is never cut, so a conversation
that grows by what the model writes does not shrink, however often the mod cuts.
A fold does take it along.

### Where the pointer band actually is

Measured on 2.1.321, in estimated tokens rather than by eye, because the answer
turns on where a result arrives at all.

Bash output has a ceiling in front of it. Results over roughly 30,000 characters
are written to a side file and only a 2 KB preview reaches the model: 30,000
characters arrived whole, 31,000 did not. `estimateTokens` charges four
characters to the token for Latin text and 1.5 for wide glyphs, so that ceiling
is 7,500 tokens of English output or 20,000 tokens of Chinese. Both are short of
`pointerTokens`, so **a `Bash` result can never become a pointer on this host**,
whatever it prints.

`Read` does not share that ceiling. One read of 49,957 Chinese characters over
821 lines arrived whole, middle intact, and estimates at 32,634 tokens — over the
threshold. So the pointer card is reachable here, but only through that door and
only in a band:

| one result | arrives | estimate | card |
|---|---|---|---|
| 30,000 chars, English | yes | 7,500 | collapsed |
| 30,000 chars, Chinese | yes | 20,000 | collapsed |
| 49,000 chars, Chinese | yes | ~32,700 | **pointer** |
| 128,000 chars, English | no | 32,000 | — |

An English result would need 128,000 characters to cross the threshold, which
nothing here delivers. Chinese past 50,000 characters would have to arrive from
somewhere other than `Bash` or a single `Read`. Inside the band is a hand-built
case, not something a working session produces.

What a pointer buys is not volume. Card size is set by how many lines the result
has and how long they are, never by how big it is: a line-oriented Chinese result
gives 1,003 characters collapsed at 10,000 tokens and 1,004 at 50,000, with the
pointer at 605 and 606. On a result that is one enormous single line the pointer
card is four characters *larger* than the collapsed one, because both shapes keep
the same lines and the pointer's sentence is longer. There is no size argument
here at all.

The point is what the card says. An eight-line tail of a 33,000-token result
reads as if it were representative when it is not; a two-line pointer says the
body is gone. For results this large that is the whole of the value, and this is
the only shape that reaches it.

To check the numbers against the copy that is actually installed, rather than
trusting this page:

```sh
cd ~/.claude/plugins/cache/live-compact-local/cc-live-compact/<version>/hooks
node --experimental-strip-types -e '
import { estimateTokens, cardText, POINTER_TOKENS } from "./plan.ts";
const shape = n => Array.from({ length: Math.ceil(n / 26) }, () => "测".repeat(39)).join("\n");
for (const n of [10000, 30000, 50000]) {
  const text = shape(n), est = estimateTokens(text);
  const make = pointer => cardText({ tool: "Read", toolUseId: "toolu_x", text, pointer, input: { command: "cat x" }, shadow: "/p/x.json" });
  console.log(n, "tokens →", est, "est,", make(false).length, "chars collapsed,", make(true).length, "pointer");
}' 2>/dev/null
```

The band is also on a countdown. When this was measured a result had to age three
rounds before the planner would touch it, and a host that summarises the conversation on its own
first takes it away. First attempt: the 32,634-token read arrived with the engine
reporting 291,405 tokens, and by the time its third round had closed the host had
already replaced the history with a summary — 1,121 rows down to 20, 291,405
tokens down to 136,459. Nothing was cut.

Second attempt, with the conversation left alone: the payload aged its three
rounds without the host summarising first, and the mod cut it. The copy is 52,236
characters over 822 lines, estimates at 33,122 tokens, and its digest matches
what the card carries. The card reads `Tool Read result: pointer only`, keeps two
lines at each end, and closes with `The body was dropped here`. That is the first
pointer card this mod has printed on a live session — so the band is reachable;
it just has to win a race against the host's own summarizer, and it won the
second one.

## Installing

The repository carries its own `.claude-plugin/marketplace.json`, so a clone is
both a plugin and a marketplace. In a session:

```
/plugin marketplace add <owner>/cc-live-compact
/plugin install cc-live-compact@cc-live-compact
```

From a shell, against a clone:

```sh
claude plugin marketplace add /path/to/cc-live-compact
claude plugin install cc-live-compact@cc-live-compact -y --scope user
```

While developing, load it from disk without installing:

```sh
claude --plugin-dir /path/to/cc-live-compact
```

Type checking needs one load first. `hooks/*.ts` import the engine's
`claude-code` module from `.claude-plugin/types/`, which the engine writes when
the plugin loads and which `.gitignore` excludes. On a fresh clone `tsc` cannot
resolve that module until the plugin has been installed and loaded once; the
runtime is unaffected either way.

## What it does not cover

- Subagent turns are left alone; only the main conversation is previewed, cut and
  folded.
- The shadows are not cleaned up. A long-lived session leaves one small JSON
  file per cut result under `shadow/<session>/`. The state files are not cleaned
  up either: one per session id, and a host that forks hands out new ones.
- It makes a conversation smaller; it does not promise that nothing is missed.
  Judge it on what a session still remembers, and on `/live-compact`.

## How it asks for a compaction

The cut lives in a `session.compact` hook, and the mod has to ask for that
event. The direct way, `$.session.compact()`, is refused in a headless (`-p`)
or SDK-hosted session — every session an embedding application runs:

```
HooksError: $.session.compact: not available in a headless (-p / SDK) session
yet: compaction here runs inside a turn (a /compact prompt); catch it and carry
on
```

So the mod asks the way a person would: it runs `/compact` with a marker as its
arguments (`$.command.run({ command: 'compact', args: 'live-compact-cut' })`).
The engine runs that command once the session is idle, the event comes back as
`session.compact` with `trigger: "manual"`, and the marker in `instructions`
tells this mod's ask from a `/compact` someone typed, which goes to core's
summarizer, untouched. The engine's own compaction (`trigger: "auto"`) needs no
ask: the mod answers the same event, or passes it on.

The workaround is not original here:
[cc-autocompact](https://github.com/TrenzDev/cc-autocompact) queues `/compact`
the same way after meeting the identical `HooksError`, and this mod took the
approach from it.

The hook then answers `{ messages }` itself instead of calling `next`, so no
summarizer is sent: the conversation becomes the cut one, and the rows before
the cut keep the engine's `handle`.

Two things follow from asking this way:

- When nothing is worth cutting the hook answers `{ skip }`, never `next`: a
  compaction asked for and then left to core would hand the summarizer this
  mod's marker as an instruction.
- Each ask records a `<command-name>/compact</command-name>` row in the
  transcript. A cut drops those rows; they are bookkeeping, not conversation.

Any rewrite also drops earlier `/live-compact` requests, and their reports with
them. The engine sends the host a copy of what it carries over, so an old report
used to be printed again after every cut.

### What the trigger reads

It asks only when it has a reason, and reads the cheapest thing first:

1. **The window.** `$.session.usage({ breakdown: "summary" })` answers the
   last response's input tokens, the window, and — inside the local
   breakdown — the count the engine's own summarizer fires at. Below
   the start, or past a `bigGate` you set, nothing is asked.
2. **The session's rows**, when `$.session.messages()` answers with them. A
   list adding up to less than `minTokens` is treated as a tail rather than
   the conversation, and decides nothing. A list that is big enough is
   planned on: a turn with nothing old enough to cut is passed over without
   an ask, which keeps the `Not compacted · …` line out of the transcript.
3. **The cadence on disk.** 2 turns after a cut, 2 after an ask that found
   nothing — one turn is always left alone in between. It lives in
   `~/.claude/live-compact/state/<session>.json` because this host may run each
   turn in a fresh process: an in-process counter resets, and the mod would ask
   every turn.
4. **The price**, with `cutTiming: economic`: what the ready cut would save on
   every request, against what it would make the next one send again.

The compaction hook still decides with the conversation the engine hands it,
which is the whole session. Its `seen` field in the state file records what
the trigger last read (`tokens`, `window`, `gate`, `rows`, `rowTokens`), so a
turn that was passed over can be explained afterwards without a log.

### Verified

In a real SDK-hosted session on engine 2.1.321 (2026-11-16), unprompted:

- the trigger asked by itself; the transcript row for the `/compact` carries
  `origin: {"kind":"plugin","name":"cc-live-compact"}`, so it was the mod, not a
  person;
- the hook answered with two cuts (a file read and a command dump), both
  originals landed under `shadow/`, and the rows in the transcript carry the
  cards;
- the engine recorded `session.compact` with `trigger: manual` after 44 ms —
  no summarizer ran.

In a headless session on a copy of a real conversation:

- `$.command.run({ command: 'compact', args: … })` runs, and the event arrives
  as `session.compact` with `trigger=manual` and the marker in `instructions`.
- A hook answering `{ messages }` is installed: the conversation read back
  afterwards carried the cards, with `total_cost_usd` unchanged — no summarizer
  ran.
- A hook's `{ skip }` is honoured (`Not compacted · <reason>`), and an ask
  without the marker reaches core.
- Asked by hand on the whole conversation, the cut replaced eleven results and
  saved 30,331 of 178,181 tokens, with eleven shadow copies written.
- Asked by the trigger itself — one ordinary turn, no `/compact` typed — it
  asked, cut what was left to cut on that copy and wrote the shadows: the
  trigger path works end to end.

The engine's own checks, for 0.6.0 on 2.1.357 (2026-12-24):

```
claude plugin validate .   →  passes
claude plugin test .       →  200 pass, 0 fail
tsc -p .                   →  clean
```

Standing in for the summary was also run in the real 2.1.357 engine against a
stand-in model on the same machine, reading forty files with a 100K window: the mod
answered six times in the middle of one turn, no summary was made, and the turn
finished. In two more runs, with a 200K window and a stand-in that folds when asked,
two folds accepted in the running turn were put in place at the threshold together
with 20 cuts, under a Claude and a DeepSeek model name alike. The stand-in enforced
the API's check on signed reasoning as documented; the real API was not involved,
and the engine did not prepare a summary ahead of time there, so declining one is
covered by the suites alone.

0.4.0 has run in live sessions on this machine since 2026-12-24. Before that it was
checked with a replay, offline, of the 360 transcripts on one
machine: 75,000 tool results holding 32.9M tokens. Previews would have kept 7.1M
of those (22%) out of the prompt. In the 153 conversations that could be put back
together from the file, 597 ranges were offered, folded and applied; every call
kept its result, every prompt stayed, and all 4,642 directory entries opened. In
another 186 the file alone does not say which rows were sent, so they were left
out. The replay found two mistakes the suites had not, both fixed and covered now.

The suites also run with no host and no `claude` on `PATH`:

```sh
bash test-harness/run.sh        # → 352 tests, 352 pass, 0 fail
```

`test-harness/stand-in/testing.js` supplies the one module the suites import —
`describe`/`test`/`expect` and the `($, on)` fixture — and its neighbour
`fixtures.js` stands in for the engine beneath the mod. `test-harness/loader.mjs`
points that specifier at the stand-in and resolves the extensionless `./plan`
import the way the host does. No package install; all it asks of Node is type stripping, which is on by default from 22.18.

**It runs `hooks/` itself, not a copy.** `run.sh` changes into `hooks/` before
starting Node because the fixture imports `register.ts` from the working directory;
there is nothing to refresh and no way to test a stale build by accident. Earlier
runs of this suite worked off copies in a gitignored directory, which is exactly
the mistake that arrangement invites.

A whole cut was then followed on 0.3.5, in a real session on 2.1.321
(2026-11-16), four results in one pass:

- the trigger asked unprompted at `turns: 2` against `CADENCE_FIRST`;
- the state it wrote afterwards read `turns: 0, cadence: 2` — the tighter
  cadence this version ships;
- each original under `shadow/<session>/` matched, byte for byte, the result
  the engine had sent, and each card appears once in the active rows;
- the requests either side of the cut read `135,565 → 126,169`, against the
  `46,481 → 5,127` bytes the four results became;
- the following turn was passed over silently (`turns: 1, cadence: 2`) and no
  new shadow appeared, so the wait outlived a turn rather than the process.

And the host's own summarizer was caught doing its thing in the same session,
which is where the 222,206 figure above comes from:

- `trigger: "auto"` — no person, no mod: the host decided;
- 222,206 tokens → 13,440, in 25.9 s, i.e. a model call (this mod's cuts take
  47–55 ms and call nothing);
- four messages preserved (`preservedMessages`), the rest replaced by a prose
  summary. Whatever a card had cut is inside that summary now, not beside it.

## Licence

MIT (`LICENSE`), except for what is adapted from Penro Loop, which is Apache-2.0
(`LICENSE-PENRO`). `NOTICE` says which files.
