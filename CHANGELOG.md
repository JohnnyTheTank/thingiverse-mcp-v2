# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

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

[1.0.2]: https://github.com/JohnnyTheTank/thingiverse-mcp-v2/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/JohnnyTheTank/thingiverse-mcp-v2/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/JohnnyTheTank/thingiverse-mcp-v2/compare/v0.1.0...v1.0.0
[0.1.0]: https://github.com/JohnnyTheTank/thingiverse-mcp-v2/releases/tag/v0.1.0
