# Business card skills

[繁體中文](README.md) · [Back to My Network](../README.en.md)

| Goal | Download one skill | Requirements |
|---|---|---|
| Turn paper business cards into vCard or Google Contacts CSV | [Download card-to-vcf.zip](https://github.com/TED-H-com/my-network/releases/download/v0.3.0/card-to-vcf.zip) | An assistant that can run Python 3 and read images or pasted text. Works without My Network. |
| Look up saved cards and follow-ups or export a selected phone list | [Download my-network.zip](https://github.com/TED-H-com/my-network/releases/download/v0.3.0/my-network.zip) | An existing My Network address book connected to your assistant over MCP. File export also requires Python 3. |

**Check where the data goes.** Neither skill sends cards to the project authors. A hosted assistant may receive and retain your images, text, contact details returned by tools, and generated files according to its settings. This also applies to a local MCP connection. For device-only processing, use a local model and execution environment with external services and cloud sync disabled.

## Install once

Unzip the download and place the enclosed folder in your assistant's skills directory. Keep the scripts, agents and references subdirectories when present. If using the source tree, package it first with the command below so that each ZIP includes the shared exporter.

| Assistant | Example path after installation | Invoke in a new chat |
|---|---|---|
| [Codex](https://developers.openai.com/codex/skills/) | `~/.agents/skills/card-to-vcf/SKILL.md` | `$card-to-vcf` or `$my-network` |
| [Claude Code](https://code.claude.com/docs/en/skills) | `~/.claude/skills/card-to-vcf/SKILL.md` | `/card-to-vcf` or `/my-network` |

`~` means your home directory. If the skill is missing, check for an extra enclosing folder and restart your assistant.

## Save a contact to your phone or export Google Contacts CSV

Attach the front and back of a card or paste the text. Try “Make me a .vcf from this card. Keep both scripts and flag anything hard to read.” You can include several people in one file.

Your assistant reads the image. The [bundled writer](card-to-vcf/scripts/write_contacts.py) uses only the Python standard library to create vCard 3.0 or Google Contacts CSV files offline. Check the numbers and email addresses, then open the .vcf on your phone to import. The file contains unencrypted text. Your address book's settings control any subsequent sync.

For a batch, try “Convert these cards into a Google Contacts CSV.” Exporting runs offline. Importing the file into Google Contacts sends the records to Google. When opening a spreadsheet, treat phone columns as text to preserve leading zeros and plus signs. The writer prefixes formula-like cells with an apostrophe.

## Connect your address book

Skip this section for card-to-vcf. If My Network MCP is already connected, try “Which follow-ups are due today or overdue?” or “Export a CSV phone list for the Conference tag with only names, number types and numbers.” You can also request Google Contacts CSV for selected people. Read access is sufficient for these lookups and exports.

**Desktop users** can keep My Network open and create a read token in Settings → API tokens. Use the displayed MCP client configuration in your assistant's private HTTP MCP settings on the same computer. Supply the URL and authorization fields in the format your assistant expects. Keep the one-time token display out of chat. If the connection fails after restarting the app, check the current port.

### Self-hosted installations

For a default local SQLite installation, your assistant can launch the stdio tool directly without a URL or token. In a macOS, Linux or WSL shell, open your existing My Network source directory and run **one** line matching your assistant and installation. The Node examples assume a completed build. Replace the data path with the directory you already use. A wrong path can create an empty database. The Docker examples require a running service.

```sh
# Codex + Docker
codex mcp add my-network -- docker compose -f "$PWD/compose.yaml" exec -T my-network mynetwork mcp --scope read
# Codex + Node
codex mcp add my-network -- node "$PWD/dist/cli/main.js" mcp --scope read --data-dir "$HOME/my-network-data"

# Claude Code + Docker
claude mcp add --transport stdio my-network -- docker compose -f "$PWD/compose.yaml" exec -T my-network mynetwork mcp --scope read
# Claude Code + Node
claude mcp add --transport stdio my-network -- node "$PWD/dist/cli/main.js" mcp --scope read --data-dir "$HOME/my-network-data"
```

The Claude Code commands register the server for the current project by default. See [connection options](my-network/references/connect.md), [Codex MCP](https://developers.openai.com/codex/mcp/) or [Claude Code MCP](https://code.claude.com/docs/en/mcp/) for other installations.

The read-only scope allows contact, card and reminder searches. Change the connection from `--scope read` to `--scope write` only if you want the assistant to create contacts or edit reminders. This also enables other write tools. Ordinary lookups need no second AI service. The optional `ask_contacts` tool sends the question and tag names to the provider configured in My Network and can incur charges.

## Test and package from source

Run from the repository root with Node 22.18 or later, project dependencies installed and Python 3 available. The tests use a temporary database and fictional contacts. Each ZIP contains the files needed by the skill and the license.

```sh
python3 -m unittest discover -s skills/tests
python3 skills/package.py --out dist/skills
```
