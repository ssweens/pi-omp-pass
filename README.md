# pi-omp-pass

Pi provider extension for [Omp Pass](https://pass.omp.sh/) via [Stencil Cloud](https://cloud.stencil.so).

## Install

```sh
pi install git:github.com/ssweens/pi-omp-pass
```

## Authenticate

In Pi, run:

```text
/login stencil
```

Paste an Omp Pass API key (`sk-omp-…`). The key is stored by Pi in `~/.pi/agent/auth.json`.

Alternatively, set `STENCIL_API_KEY` before starting Pi. Set `STENCIL_CLOUD_URL` only when using a non-default Stencil Cloud endpoint; the default is `https://cloud.stencil.so`.

## Use

Choose an Omp Pass model with `/model`, or use its provider-qualified ID:

```text
stencil/openai/gpt-6.3-astra
stencil/anthropic/claude-sonnet-5-5
stencil/deepseek/deepseek-v4.1-flash
```

The extension discovers the account's chat models from `GET /v1/models`. A fallback catalog is available before discovery. It routes Anthropic Messages, OpenAI Responses, and OpenAI Chat Completions models through Pi's built-in API adapters, and exposes Jev classifiers through Stencil's System One API.

Two tools use the same Omp Pass credential:

- `stencil_web_search(query, limit?, recency?)` calls Stencil's Parallel-backed `POST /v1/search` route.
- `stencil_decide(state, questions)` asks Jev for typed `bool`, `choice`, or `score` answers with confidence/probability data.

Spotlight starts off. Use `/spotlight on`, `/spotlight off`, and `/spotlight status` to switch it live; the setting lasts until Pi exits. Spotlight ranks long text-only tool results through `POST /v1/spotlight`. `PI_SPOTLIGHT_TOOLS` optionally restricts shaping to a comma-separated list of tool names; unset or `*` means all tools. The original result is saved under the active Pi session's `spotlight/` artifacts directory and its path is appended to the shaped result. Errors or unsupported results are left unchanged; Spotlight is skipped when session storage is disabled.

`STENCIL_SEARCH_URL` and `STENCIL_SPOTLIGHT_URL` override the respective routes. `STENCIL_SPOTLIGHT_MODEL` overrides the default `whiskers-latest` model. `STENCIL_CLOUD_URL` changes the deployment origin for all default routes.

Pi's displayed model costs use Cloud list-price metadata; they do not report Omp Pass subscription-pool usage.

## Development

The extension entry point is `extensions/omp-pass/index.ts`; route clients are in `extensions/omp-pass/features.ts`. Pi supplies `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and `typebox` at runtime. Run the local contract tests with `bun test ./test/features.test.ts`.
