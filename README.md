# Ferrum documentation MCP

Search [Ferrum’s Serial Port and Software API docs](https://docs.xferrum.dev/). The server returns official links by default.

**Hosted MCP:** [https://mcp.nanoed.net/ferrum](https://mcp.nanoed.net/ferrum). No local setup or API key required.

## Run locally (optional)

With Node.js 24, run:

```sh
npm ci
npm run dev
```

## Add to Codex

```sh
codex mcp add ferrum --url https://mcp.nanoed.net/ferrum
```

## Add to Claude Code

```sh
claude mcp add --transport http ferrum https://mcp.nanoed.net/ferrum
```
