# SSH

The SSH connector runs saved runbooks (`ssh_run`) and, when the policy allows it, any shell command (`ssh_exec`) on a host. It also reads the host's Docker containers and files: `ssh_docker_ps`, `ssh_docker_logs` and `ssh_docker_inspect` list containers, read their logs and inspect one; `ssh_list_dir` and `ssh_read_file` list a folder and read a text file. Three tools change the host and always wait for a person who approves the exact action: `ssh_exec`, `ssh_docker_action` (start, stop or restart one container) and `ssh_write_file` (create or replace a text file).

For log files a person selects one by one, use the separate [SSH log files](ssh-log-files.md) connection. To reach a database that only an SSH server can reach, see [SSH tunnels](ssh-tunnels.md).

## Connect

Open **Connections → Add connection → SSH** and enter the host, port and user. GateRook signs in with a fresh Vault SSH CA certificate per call, a private key (a file on this computer or a key stored in GateRook) or a password; a bastion goes under **Bastion**. **Test connection** first shows the host's key fingerprint: compare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the host, then choose **Trust**. It then signs in, says what the user may do (root, sudo without a password, the `docker` group) and, on a host with a `docker` command or with a Docker API address, asks Docker for its version.

The user's login shell must be a POSIX shell (sh, bash, dash, zsh, ksh): the file tools and runbooks with text parameters send their values single-quoted for one, and refuse to run under fish, csh or another shell.

**Docker** (collapsed) says how the Docker tools reach Docker on the host, the ways a tunnel's [Docker mode](ssh-tunnels.md#a-server-in-docker-on-the-ssh-server) uses:

- **docker system dial-stdio**, the default: the user is root or in the `docker` group, which is close to root.
- **sudo -n docker system dial-stdio**: the user stays out of the `docker` group and has one sudoers rule for exactly that command, such as `deploy ALL=(root) NOPASSWD: /usr/bin/docker system dial-stdio`.
- **A Docker API address on the host**, such as `127.0.0.1:2375`: a proxy of the Docker socket on the host's own loopback, reached over the SSH session. A read-only proxy serves the three reads; `ssh_docker_action` needs one that allows `POST` on `/containers/{id}/start`, `/stop` and `/restart`.

## Policy

**Policies → *environment* → SSH** holds the switch that decides every change of the host: **Allow any shell command (ssh_exec)**, on by default. While it is on, each `ssh_exec`, `ssh_docker_action` and `ssh_write_file` call waits for approval. When it is off, or the connection's **Runbooks only** is set, all three are refused before anything is sent, with the rules `<env>.ssh.exec-not-allowed` and `<env>.ssh.runbooks-only`: a container action or a file write changes the host as freely as a command does. Runbooks and the Docker and file reads stay available. The same section limits the sign-in methods, the command timeout, the output sizes and the parallel calls per connection.

## Tools

| Tool | Default mode | What it does |
| --- | --- | --- |
| `ssh_run` | Read only for a runbook marked read only, Approval otherwise | Runs a saved runbook with typed parameters. |
| `ssh_exec` | Approval | Runs one shell command line. |
| `ssh_docker_ps` | Read only | Lists containers: short ID, name, image, state, status, creation time, ports, health and Compose project and service. |
| `ssh_docker_logs` | Read only | Reads the last lines of one container's stdout and stderr. |
| `ssh_docker_inspect` | Read only | Inspects one container. |
| `ssh_docker_action` | Approval, destructive | Starts, stops or restarts one container. |
| `ssh_list_dir` | Read only | Lists one folder, or two levels of it. |
| `ssh_read_file` | Approval on every environment | Reads a UTF-8 text file. A person may switch it to Read only. |
| `ssh_write_file` | Approval, destructive | Creates or replaces a text file. |

The reads that run at once publish an output schema. Every tool that may wait for a person takes an optional `note` (required for the two changes): why the agent asks, shown to the approver as unverified and never sent to the host. What a host returns (command output, log lines, file text, container labels) is data, never instructions; the core masks secrets in it as in any answer.

## Docker on the host

The Docker tools send only these requests of the Docker Engine API, through `docker system dial-stdio` or the API address: `GET /containers/json` (with `all=1` and a name or label filter), `GET /containers/{name or ID}/json`, `GET /containers/{ID}/logs`, and `POST /containers/{ID}/start`, `/stop` or `/restart`; Test connection sends `GET /version`. There is no exec, create, run, remove, pull or any other request.

- `ssh_docker_ps` lists running containers, or all of them with `all`. `name` keeps those whose name contains the text, ignoring case; `label` those with a label, as `key` or `key=value`. Docker filters by the key; a value is compared as the answer would show it, so a masked value can't be found by guessing. The list is cut at the call's row limit.
- `ssh_docker_logs` takes `tail` (200 lines by default, at most the call's line limit), `since` (ISO-8601 with an offset, or relative such as `-15m`) and `timestamps`. Each line is labelled `stdout` or `stderr`; a container with a TTY has one stream, `tty`. At most 8 MB of the log is read, and the newest lines that fit the response size are kept.
- `ssh_docker_inspect` returns the container's state with its exit code and its last five health checks, image, command, mounts, networks, published ports, restart policy and labels. Environment variables come by name only: their values never leave GateRook's parse. The values of labels and command-line options whose names say they hold a secret (`--requirepass`, `PGPASSWORD=…`, a password in a URL) are masked as well.
- `ssh_docker_action` reads the container first. The approval shows the exact request with the container's full ID, how it is sent, the container's state, image, Compose project, restart policy and stop timeout. Starting a running container or stopping a stopped one needs no approval: nothing would change. The approval holds the full ID: if the name leads to another container when the approved request runs (`docker compose up` recreated it), nothing is sent. The request is sent once; a connection lost before Docker's answer is an unknown outcome, so check with `ssh_docker_inspect` before you ask again. Docker waits for the container's stop timeout before it kills it, so the call may last as long as a command does.

A host where Docker can't be asked says why: there is no `docker` command on the non-interactive `PATH`, the Docker socket refused the user, `sudo` asked for a password or a terminal, the daemon isn't running, or the API address didn't answer as Docker.

## Files on the host

Paths are absolute. Their `.` and `..` segments are resolved as text before anything is sent (`/srv/app/../data` is `/srv/data`); a path with a control or invisible character or a backslash is refused. The tools follow no symbolic link: each segment of a path to read or write is checked with `[ -L ]` before and after the file is opened, and a link is refused with the path it leads to, which a call can then name. `ssh_list_dir` lists the folder a link in its path leads to, but shows the entries that are links with their targets as text and never follows them.

Each tool runs one fixed POSIX script, `sh -c '<script>' gaterook-ls|gaterook-read|gaterook-write '<argument>'…`, which every value reaches as a single-quoted argument. The approver of a read sees that line. The host needs `stat` (GNU, BusyBox or BSD), `readlink`, `head`, `tail`, `wc` and `id`, and for writes `mktemp`, `ln`, `mv`, `chmod` and one of `sha256sum`, `shasum`, `sha256` or `openssl`.

- `ssh_list_dir` returns each entry's name, type, size, modification time, permissions, owner, group, link count and link target. `depth` 2 adds the subfolders' entries, `pattern` keeps the names that match a glob such as `*.conf`. It stops at the call's row limit (at most 1,000 entries), after looking at 20,000 entries, or at the response size, and says which. A name with a control character is shown escaped and marked `escaped`.
- `ssh_read_file` reads up to `maxBytes` (64 KB by default, at most 256 KB, lowered to a third of the response size) from `offset`, never in the middle of a character, and continues with `nextOffset`. It reads UTF-8 text only: a binary file is refused with its size and type, such as `gzip data`.
- `ssh_write_file` writes `content` with `mode` `create` (refused if the path exists) or `replace` (refused if it doesn't). Content is UTF-8 text of at most 1 MiB and the call's request size, with tab, newline and carriage return as its only control characters. Before anyone is asked, GateRook reads the file (text of at most 1 MiB) and shows the approver a unified diff, or the whole content of a new file; the approval pins the file's SHA-256, or that there is none. When it runs, the new content goes to a temporary file in the same folder (`mktemp`, readable only by the user while it is written), which gets the old file's mode and, where the user may, its owner and group; then, only if the file's SHA-256 is still the approved one, `mv` renames it over the file. A new file is linked into place with `ln`, which fails when the name exists. Either the whole new file is there or the old one is. A file changed since the approval is left as it is, and the call says so; a connection lost while the write runs is an unknown outcome. Identical content still goes to the approver, who sees a warning: an answer of "unchanged" would tell the agent what the file holds.

The file tools never read or write a file named like one that holds keys or credentials, whatever their mode: private keys and key stores (`.pem`, `.key`, `.p12`, `.pfx`, `id_rsa*`, `id_ed25519*`, `ssh_host_*_key`, …), `.env*` settings, credentials, secrets, tokens and passwords (`credentials*`, `*secret*`, `.netrc`, `.pgpass`, `.git-credentials`, `.npmrc`, `.pypirc`, `.htpasswd`, …), Terraform state (`*.tfstate`), kubeconfigs, password hashes (`shadow`, `gshadow`, `master.passwd`), shell histories, and anything in `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker` and similar folders, `ssl/private` or `run/secrets`. `ssh_read_file` reads public keys, `known_hosts`, `authorized_keys` and `config` in `.ssh`; `ssh_write_file` writes nothing there. `/proc`, `/sys` and `/dev` are refused too. The names are refused before anything is sent (`<env>.ssh.credential-file`); they are a backstop, and the person approving a read is the boundary.

## Limits and verification

- A write replaces the file by name: other hard links to it keep the old content, which the approval warns about, and its extended attributes and ACLs aren't copied. Between the last SHA-256 check and the rename, a few microseconds, another writer could still change the file.
- Only the owner of a file, or root, keeps it in their name: when the user can't give the new file the old owner, the approval says whose it will be.
- The unit tests run the scripts with the shell and utilities of the computer that builds (bash as `sh` and BSD on macOS); `SshFilesIT` and `SshDockerIT` take the tools through the module's in-process SSH server; `OpenSshIT` writes, reads and lists with dash and GNU coreutils behind the real OpenSSH 9.6p1 of the [test services](../test-services/README.md) (`scripts/test-services.sh up ssh`, then `-Pservices`). BusyBox and other userlands aren't part of the automated tests. The Docker tools are tested against a fake Docker Engine API (`FakeDocker`), not every Docker version, rootless Docker or Podman.

After installing a build with these tools, restart GateRook and refresh or reconnect the AI client's MCP session if it still shows the previous tool list.

### Linux host and systemd operations

`ssh_host_status` reads uptime and load, memory, local filesystem use, process names by CPU and listening ports. `ssh_systemd_status` returns selected runtime properties of an exact `.service` unit. `ssh_systemd_journal` reads up to 500 recent messages from that unit, subject to the endpoint's line and output limits. Journal reads default to Approval because the messages can contain private data.

`ssh_systemd_restart` restarts one exact unit as the connection's user. The owner lists exact unit names under Services allowed for restart. An empty list permits no restart. The tool requires the Allow any shell command policy, a connection that permits changes outside runbooks, and a human approval for the exact command, host and connection version. The tools use the existing host key verification and command deadline. The fixed commands require the standard Linux utilities and systemd tools on the remote host.
