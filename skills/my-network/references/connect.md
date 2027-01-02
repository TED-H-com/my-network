# Connect an existing installation

Check for a configured connection first. If none exists, help the owner connect only the installation they identify. Use an absolute path to the matching My Network version and the existing data directory. A wrong path may initialize an empty database. The examples assume a default local SQLite installation.

For a local Node build, the MCP client's stdio command is `node`. Its arguments are:

```json
["/absolute/path/to/my-network/dist/cli/main.js", "mcp", "--scope", "read", "--data-dir", "/absolute/path/to/my-network-data"]
```

For an existing running Compose service, use `docker` with these arguments:

```json
["compose", "-f", "/absolute/path/to/my-network/compose.yaml", "exec", "-T", "my-network", "mynetwork", "mcp", "--scope", "read"]
```

For an HTTP-only installation, use the connection details in Settings and a read token stored through the client's private configuration. Local stdio does not require an HTTP address or token. Only the owner can decide to grant write access.

If MCP is unavailable and the owner has authorized an existing local CLI, use its narrow read operations where sufficient. For example, `mynetwork cards --status draft --limit 5 --json --data-dir /absolute/path/to/my-network-data` lists drafts. The Node equivalent replaces `mynetwork` with `node /absolute/path/to/my-network/dist/cli/main.js`. Do not export the full address book to answer a lookup or substitute CLI writes after a read-only denial.
