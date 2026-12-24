# model-choice-review evals

Offline behavior bench for `plugins/analytics/review-prompt.md` (the scheduled model-choice review). Each case embeds canned `domios plugin analytics cohorts` output and probe state in the eval prompt; tools are disabled, so no daemon is touched.

Cases: nothing to say (silent), overkill (cheaper and faster, one `domios send --tab main` report), faster but quality worse (keep, silent), not enough data (no ranking, silent), probe already running (no second probe), same finding already proposed (silent).

```bash
bash evals/model-choice-review/run.sh [extra runner args]   # --runs 3, exits 0 when all pass
```
