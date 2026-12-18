# Working on OpenCode plugins

- Read the [package map](README.md) and the target package's docs first. For the ACP bridge,
  follow [antigravity-acp/AGENTS.md](antigravity-acp/AGENTS.md).
- Work in a separate checkout and use an isolated test server. Source saves in `antigravity-acp/`
  and builds into a configured `dist/` can reload plugins and interrupt active sessions.
- Run checks from the package directory. Keep each package independently installable.
- Review the entire outgoing history for private paths, credentials, captures and generated files.
  Preserve the license notices when copying or distributing code and icons.
