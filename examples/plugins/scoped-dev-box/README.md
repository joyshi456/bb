# Scoped Dev Box

This optional server plugin connects a single trusted Linux machine to a Mac running bb 0.52. It uses a loopback SSH reverse forward. It does nothing until configured. It does not change the default bb server or its CLI.

## Setup

Use a private copy of the plugin directory outside version control. In server.ts, set the SSH alias, verified hostname, enrolled bb host ID, project ID and owner user ID. Keep those values out of the public example. The SSH alias needs noninteractive authentication, a verified host key and permission to forward a loopback port. Keep GatewayPorts disabled. The Mac needs /usr/bin/ssh, /usr/bin/sqlite3 with JSON support and the default ~/.bb data directory.

Install the private copy as a local plugin. Use the machine route http://127.0.0.1:39886 on the Linux host. The plugin forwards bb installation, enrollment, authenticated daemon traffic and the MCP gateway to the local server on port 38886. Use only one forward on that port. Reload the plugin after configuration changes. Disabling it disconnects the machine.

## From a bb agent on Linux

- Read a visible thread by ID with `bb thread output <id>`, `bb thread history <id>`, `bb thread show <id>` or `bb thread log <id> --limit 10`.
- Create a visible child thread with `bb thread spawn --project "$BB_PROJECT_ID" --prompt "Review the changes"`. The new session appears beneath the authenticated caller in the sidebar. The optional `--parent-self` flag gives the same result. Choosing another parent is denied. Child completion does not wake the parent. The bridge pins the workspace to the caller's current environment, the provider to Codex and the permission mode to accept-edits. Only plain text is accepted.
- Open a blank interactive shell with `bb terminal create --thread "$BB_THREAD_ID" --title "Setup"`. The desktop user can open it in the thread's terminal panel. The bridge rejects command arguments, terminal input, terminal history and access to other terminals.

## Trust boundary

The bridge forwards machine authorization to bb. It separately checks bb's signed caller token on the Mac and reads live membership from the local database in read-only mode. Both threads must be visible, unarchived and undeleted in the same ready environment, matching the configured owner, project and machine. Treat the token as sensitive. The bridge permits reads across that environment, including prompts and output. Each create route allows one request per five seconds. Requests over 32 KiB, arbitrary CLI routes, the UI and global status are denied.

The shell and agent run under the Linux account. This does not isolate secrets from other processes running as that user. Do not paste credentials into prompts or enter them as shell commands. Use a trusted secret manager or a dedicated hidden-input prompt.

The verification code depends on bb's local thread signature format and schema. Recheck it when upgrading bb. Missing keys, unknown payloads and failed membership checks reject the request. No server credential is copied to Linux by this plugin.
