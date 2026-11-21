# panopticon (Claude Code plugin)

Behavioral oversight for Claude Code agents. This folder is the plugin. The runtime is the npm package [`@juanako/panopticon`](https://www.npmjs.com/package/@juanako/panopticon), which the plugin runs through `npx`.

- `hooks/hooks.json`: lifecycle hooks. SessionStart is a command hook that does first-run setup and starts the daemon. The other events are HTTP hooks to `127.0.0.1:8419`.
- `.claude-plugin/plugin.json`: the `panopticon-harness` MCP server (`panopticon-mcp`).

Install, modes and configuration: see the [main README](../README.md#install-as-a-claude-code-plugin).

`hooks/hooks.json` is generated from `generateHookConfig` in `src/cli.ts`. Regenerate it with `npm run plugin:hooks` instead of editing it by hand.
