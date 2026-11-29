# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- `npm run pack:mcpb` packs the MCPB bundle from a staging folder with production dependencies only
  (`npm ci --omit=dev`) and a pinned `@anthropic-ai/mcpb` CLI. The bundle no longer ships the dev toolchain
  (TypeScript, Vitest, Biome, esbuild, …) and shrinks from 68.7 MB to 3.6 MB.

## [1.1.0] - 2026-11-30

### Security

- OAuth: `/authorize` shows a consent page naming the MCP client and where the sign-in is sent back to, before
  redirecting to Thingiverse. Approval is bound to the browser with a `SameSite=Strict` cookie. Without it, anyone
  could register a client and send a victim a sign-in link that hands them the victim's account.
- Changing a published thing, uploading to a published thing and uploading from a URL now ask for confirmation.
  `thingiverse_post_comment`, `thingiverse_publish_thing`, `thingiverse_update_thing` and
  `thingiverse_upload_file` are marked `destructiveHint`, so clients without elicitation put them in front of the
  user. The server instructions tell the model to treat Thingiverse content as data, not instructions.
- Downloads and URL uploads check the address the connection actually uses, so DNS rebinding cannot reach private
  networks. More non-public ranges are blocked (6to4, NAT64 local use, Teredo, documentation ranges).
- Downloads are marked as coming from the internet (`com.apple.quarantine` on macOS, Mark of the Web on Windows),
  stay inside the download folder even through symlinked subfolders, and warn about executable file types.
- Local uploads read the file through one handle opened without following symlinks, and refuse files that changed
  after the allow-list check.
- OAuth sessions end `MAX_SESSION_SECONDS` after sign-in (default 90 days); refreshing no longer extends them.
- Client ID Metadata Documents may only name https, loopback http or native-app redirect URIs.
- The `/mcp` rate limit is keyed by Thingiverse user instead of the client id a client chooses itself.
- CI pins GitHub Actions to commit SHAs.

### Fixed

- `thingiverse_download_file`, uploads from a URL and Client ID Metadata Documents failed for every host with an
  IPv4 address ("resolves to a non-public address"). Node's `BlockList` checks IPv4 addresses against the
  `::ffff:0:0/96` rule, which blocked all of IPv4.

## [1.0.2] - 2026-11-29

### Added

- Thingiverse API errors include the Cloudflare Ray ID (`cf-ray`) and a UTC timestamp when the response carries
  one, so blocked requests can be quoted to Thingiverse support. Cloudflare bot challenges are also logged to
  stderr with their Ray ID.

## [1.0.1] - 2026-11-28

### Changed

- The server starts without `THINGIVERSE_TOKEN`. It lists its tools, resources and prompts as usual, so MCP
  clients and directory checks (such as Glama's) can inspect it; every tool call then explains how to get a
  token, without calling the Thingiverse API.

## [1.0.0] - 2026-11-28

First stable release.

### Added

- Clear tool errors when Thingiverse's bot protection (Cloudflare) blocks a request, instead of a misleading
  permissions hint.
- Resources and prompts report Thingiverse API errors as protocol errors; a missing object is Invalid Params
  (`-32602`), as the 2026-07-28 revision requires.
- A descriptive User-Agent that names the project and its URL.
- `CHANGELOG.md`.

### Changed

- **Breaking:** Node.js 22 or later is required. Node.js 20 reached end of life in April 2026.
- HTML error pages are never echoed back to the model.
- Argument completions return no suggestions instead of failing when the API is unavailable.

### Fixed

- CI: the build failed on Node.js 20, which cannot load the TypeScript build config.

## [0.1.0] - 2026-11-28

Initial release: MCP server for Thingiverse on the MCP specification 2026-07-28, with 24 tools, resources,
prompts, stdio and Streamable HTTP transports, an OAuth bridge to Thingiverse, Docker and MCPB packaging.

[1.1.0]: https://github.com/JohnnyTheTank/thingiverse-mcp-v2/compare/v1.0.2...v1.1.0
[1.0.2]: https://github.com/JohnnyTheTank/thingiverse-mcp-v2/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/JohnnyTheTank/thingiverse-mcp-v2/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/JohnnyTheTank/thingiverse-mcp-v2/compare/v0.1.0...v1.0.0
[0.1.0]: https://github.com/JohnnyTheTank/thingiverse-mcp-v2/releases/tag/v0.1.0
