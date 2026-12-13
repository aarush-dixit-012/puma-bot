# AGENTS.md

A [Hono](https://hono.dev) app running on Node.js. The Hono app is `src/app.ts` (default export); `src/index.ts` serves it with `@hono/node-server` on port 3000.

## Run

The commands below are written for npm. If the project has a `pnpm-lock.yaml`, `yarn.lock`, or `bun.lock`, use that package manager instead.

- `npm install`
- `npm run dev` starts the server with tsx in watch mode. It is for humans; do not start it to check your work.
- `npm run build` compiles with tsc to `dist/`; `npm start` runs it.

## Hono CLI

Run `npx hono --help` first, and use the CLI instead of a dev server.
The app is not at the default path, so pass `src/app.ts` to every command: `npx hono routes src/app.ts`.

## Docs

Fetch https://hono.dev/llms.txt to find the page, then fetch it with the `Accept: text/markdown` header, for example `curl -H "Accept: text/markdown" https://hono.dev/docs/guides/best-practices`.

## Telegram Bot API Docs

Official Telegram Bot API documentation: https://core.telegram.org/bots/api

Verified via Firecrawl search (`site:core.telegram.org Telegram Bot API documentation`, 2026-12-13): top result “Telegram Bot API” at that URL — “The Bot API is an HTTP-based interface created for developers keen on building bots for Telegram.”

When implementing or debugging Telegram bot features (methods, objects, `getUpdates`/`setWebhook`, `sendMessage`, etc.), fetch the docs from https://core.telegram.org/bots/api first — method/type anchors follow the name, e.g. `#sendmessage`, `#getupdates`, `#setwebhook` — instead of guessing the API shape.

Related official pages:

- Tutorial (BotFather to ‘Hello World’): https://core.telegram.org/bots/tutorial
- Bot features: https://core.telegram.org/bots/features
- Library/framework samples: https://core.telegram.org/bots/samples

Note: Firecrawl `scrape` currently reports `core.telegram.org` as unsupported; use Firecrawl `search` (or a direct web fetch) for that site.
