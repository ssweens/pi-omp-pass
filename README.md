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

Pi's displayed model costs use Cloud list-price metadata; they do not report Omp Pass subscription-pool usage. Omp-specific speed modes, Spotlight, and Web Search are not currently exposed by this provider.

## Development

The extension source is `extensions/omp-pass/index.ts`. Pi supplies `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` at runtime.
