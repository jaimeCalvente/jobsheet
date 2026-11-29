# Answers evaluation

The evaluation uses real retrieval and generation, not mocks. The runner builds a fresh, temporary SQLite index from a manifest, asks every labelled question through the same workflow the app uses, scores the result and deletes the index afterwards. It exits nonzero when any scored check fails.

## Question set

[`evaluation/cases.json`](../evaluation/cases.json) holds 30 synthetic questions over the sample corpus in `knowledge/`. 22 of them can be answered from the documents. Each of those lists the section IDs that must be retrieved and cited (for example `dunmore/1`) and regular expressions for the facts the answer must contain. The other 8 ask about undocumented prices, dates or services, or about another client's documents; for those the expected result is `insufficient` with no claims.

Three scores are reported:

| Score | Passes when |
|---|---|
| `retrieval` | Every expected section is among the four passages retrieved for the question's scope. |
| `cited_answer` | The status is `answered`, every expected section is cited, and every fact pattern matches the quoted text. |
| `abstention` | An unsupported question returns `insufficient`. |

A unit test (`test_evaluation_labels_use_visible_real_sections`) checks that every expected section exists and is visible in the case's scope, so the labels can't drift away from the corpus.

## Measured result

Run with `qwen3.5:4b` (chat) and `embeddinggemma:300m` (embeddings) on local Ollama, against `knowledge/manifest.json`:

| Measure | Result |
|---|---|
| Retrieval of every required section | **22 / 22** answerable questions |
| Cited answer with the required facts | **20 / 22** answerable questions |
| Correct abstention | **8 / 8** unsupported questions |
| Response time | median **6.2 s**, 95th percentile **7.14 s** |
| Chat tokens for the whole run | 11,650 input, 671 output |

Both misses were cautious refusals, not wrong answers. For "Which orientation do the room photos need?" and "When are the product assets due?" the right section was retrieved, but the model returned no claims, so the app answered `insufficient`. No answer in the run cited the wrong source or quoted text that wasn't in the document. Per-question outputs, citations, timings and token counts are in [`evaluation-results.json`](evaluation-results.json).

I renamed the sample clients after this run. In `evaluation-results.json` the document IDs, titles and the two clauses that name a client were updated to match the current corpus, and three questions in `cases.json` now use the new names. Everything else in the clauses, and all scores, timings and token counts, are as recorded.

These numbers describe this corpus, this model pair and one machine. A business using this should write its own acceptance questions, including close-but-wrong facts, unsupported requests and questions that cross client boundaries.

### Support-desk checks

`evaluation/check_support_answers.py` sends six questions through the ticket-scoped endpoint of a running support-desk instance, where the scope comes from the ticket rather than the request. The recorded run passed 5 of 6. It cited the incident procedure, the Dunmore Hotel's opening-hours coverage and Bhatti Homeware's revision allowance. It refused, correctly, on Bhatti Homeware's opening-hours coverage and on an undocumented revision price. On the combined Dunmore Hotel revision question it cited the agreement but left out the separate handbook clause about approval before scheduling. Staff can open the cited section and the handbook to check the full policy.

## Run it

Install the models and start the app (see [answers.md](answers.md)), then from the repository root:

```sh
# Inside Docker
docker compose exec -T portal python -m evaluation.run --report /tmp/jobsheet-eval.json

# Native, with ANSWERS_MODEL_URL pointing at Ollama
python -m evaluation.run --report jobsheet-eval.json

# Same questions against the larger support-desk corpus
python -m evaluation.run --manifest knowledge/manifest-support.json

# Ticket-scoped checks against a running support-desk instance (after `python answers_adapter.py index`)
python -m evaluation.check_support_answers http://127.0.0.1:8004
```

To evaluate another corpus, pass `--manifest` and `--cases`. Each case needs `id`, `scope`, `question`, `sources` and `checks`. Leave `sources` and `checks` empty for a question that should be refused. Section IDs are the document ID plus the 1-based position of its `##` heading. The optional report contains document excerpts, so keep it with the source material.
