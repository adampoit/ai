# AI Agent Assets

Reusable assets for AI agents: shared instructions, agent profiles, prompts, and tool-integrated skills.
This repo also ships Home Manager customizations for OpenCode and Pi Coding Agent on Nix-based setups.

## What's Included

- `global-instructions.md`: shared cross-agent rules and guidance
- `agents/`: agent profiles and behavior guidance
- `prompts/`: reusable command prompt templates
- `skills/`: local skills with docs and helper scripts
- `nix/opencode.nix`: OpenCode Home Manager module export
- `nix/pi-coding-agent.nix`: Pi Coding Agent Home Manager customizations

## OpenCode Home Manager Module

If you use OpenCode with Home Manager, this repository exports `homeManagerModules.opencode`.

### Quick Start (Nix Flakes)

Add this repo as a flake input:

```nix
inputs.ai.url = "github:adampoit/ai";
```

Enable the module in Home Manager:

```nix
home-manager.sharedModules = [
  inputs.ai.homeManagerModules.opencode
];
```

## Pi Coding Agent Home Manager Customizations

If you use Pi Coding Agent with Home Manager, this repository exports
`homeManagerModules.pi-coding-agent`. It configures Home Manager's upstream
`programs.pi-coding-agent` module, installs a pinned Pi package, shared prompts,
skills, extensions, a gruvbox theme, and formatter/LSP helper packages.

Enable the module in Home Manager:

```nix
home-manager.sharedModules = [
  inputs.ai.homeManagerModules.pi-coding-agent
];
```

The module uses the Pi package pinned and tested in this repository so runtime and extension updates remain synchronized. Customize models with the upstream module setting:

```nix
programs.pi-coding-agent.settings.enabledModels = [
  "github-copilot/claude-opus-4.6"
  "openai-codex/gpt-5.5"
];
```

`/usage` shows subscription quota and reset times reported by the signed-in
Claude Code CLI, regardless of the selected model. The custom footer shows
that quota when a `claude-code` model is selected. The quota check does not
send a model prompt. If the CLI cannot report plan limits, the footer shows
`quota unavailable` instead of an estimated API cost.

### Computer use with Cua Driver

The `cua-driver` extension registers [Cua Driver](https://cua.ai/docs/cua-driver)
as a `deferred` MCP server when it finds an installation, and the `cua-driver`
skill teaches the agent how to use it. Without an installation, nothing is
registered. Cua Driver is installed outside Nix with its official installers:
the macOS app bundle must live in `/Applications` to keep its permission grants,
and on WSL the agent drives the Windows desktop.

| Host        | Install                                                                                              | Driven desktop |
| ----------- | ---------------------------------------------------------------------------------------------------- | -------------- |
| macOS       | `/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"`, then `cua-driver permissions grant` | macOS          |
| WSL (NixOS) | In Windows PowerShell (not WSL): `irm https://cua.ai/driver/install.ps1 \| iex`                      | Windows        |
| Linux       | `install.sh` as on macOS; needs X11/XWayland and AT-SPI                                              | Linux          |

On WSL the extension uses `cua-driver.exe` from `PATH`, or the installer's
`%LOCALAPPDATA%\Programs\Cua\cua-driver\bin`, through WSL interop. `CUA_*` and
`DO_NOT_TRACK` variables set in Pi's environment are forwarded to it through
`WSLENV`. The driver sends telemetry by default; `cua-driver telemetry disable`
turns it off persistently. If no Windows install is found, a Linux install is
used.

Run `/reload` after installing, then check the server in `/mcp`.

The bundled autoformatter can be disabled for an individual project with a
project-local Pi setting:

```json
{
	"autoformat": false
}
```

Remove the setting, or set it to `true`, to re-enable formatting.

## Requirements

- `opencode` on `PATH` (only needed when using the OpenCode module/CLI)
- Any model-provider credentials needed by Pi/OpenCode
- .NET SDK (required by C#-based skills)
- Any tool-specific credentials needed by individual skills (for example, `SLACK_API_TOKEN` for Slack)

## Validation

For module-related edits, validate syntax with:

```bash
nix flake show
nix-instantiate --parse ./nix/opencode.nix
nix-instantiate --parse ./nix/pi-coding-agent.nix
```

For Pi TypeScript extension edits, run typechecking and tests from the dev shell so the expected language servers are available:

```bash
nix develop -c npm ci
nix develop -c npm run typecheck
nix develop -c npm test
nix flake check
```

Rust LSP tests use an isolated Cargo home and retain the C linker on their restricted `PATH`, so local rustup proxies cannot replace the dev shell's toolchain. Rust queries wait for rust-analyzer's ready notification, with a 60-second initialization deadline rather than a fixed sleep.

The four Pi npm development dependencies must match the release pinned by the `pi` flake input; `nix flake check` enforces this and builds the upstream runtime package.

## Pi Updates

The scheduled `update-pi` GitHub Actions workflow pins an upstream Pi release tag, updates its flake lock, and synchronizes the four npm development dependencies. If anything changed, it opens or updates a pull request before CI runs. CI automatically squash-merges the tested revision when the test job and both the Linux and macOS builds pass. If any of those checks fail, the PR stays open and CI assigns it to the repository owner.

The runtime uses [Pi's upstream Nix flake](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/flake.nix), which builds from its checked-in dependency lockfiles rather than relying on the npm tarball's contents. Upstream's Nixpkgs inputs are retained, including its Intel macOS compatibility pin.

To run the same update locally (omit the version for the latest stable release):

```bash
nix develop .#update-pi -c node scripts/update-pi.mjs 1.4.0
```

The update command uses the minimal `nix develop .#update-pi` shell. PR CI uses the default shell so real language servers are available for tests. You can also run the update workflow manually with an explicit version from the Actions UI.

## Kotlin LSP Updates

The daily `update-kotlin-lsp` workflow checks the [official JetBrains releases](https://github.com/Kotlin/kotlin-lsp/releases). When a newer build is available, it opens or updates a PR with the version and all four published archive checksums in `nix/kotlin-lsp-pin.json`. CI builds the updated package on Linux and macOS, runs the existing Linux integration tests, and squash-merges it only if all checks pass. Failed updates stay open and are assigned to the repository owner.

Run the workflow manually from Actions or run `node scripts/update-kotlin-lsp.ts` locally with Node.js 24. JetBrains preview builds expire at runtime; if a replacement isn't published in time, automation can't prevent a gap.

## License

MIT
