# Reach databases through an SSH tunnel

A database, search engine or metrics server that only a bastion host can reach can still be connected to GateRook: the connection goes through an SSH server, as `ssh -L` would, without a port opened for it on this computer and without any setup on the server beyond allowing TCP forwarding. The connection's credentials, tool modes, approvals and audit stay as they are; the SSH server only carries the bytes.

## Which connectors

| Category | Connectors |
| --- | --- |
| SQL databases | PostgreSQL and the services that use its connector (CockroachDB, YugabyteDB, Amazon Aurora and RDS, Cloud SQL, AlloyDB and the others in [compatible services](compatible-services.md)), MySQL and MariaDB, [SQL Server](sql-server.md), [Oracle Database](oracle.md) |
| Documents and key-value data | MongoDB, [Redis](redis.md) and Valkey |
| Data warehouses | [Trino and Presto](trino.md) |
| Metrics and time series | [Prometheus](prometheus.md) and the services that speak its API, [Alertmanager](alertmanager.md), [InfluxDB](influxdb.md) |
| Search and logs | OpenSearch, Elasticsearch, Loki |
| Vector databases and search engines | [Qdrant, Milvus, Weaviate, Chroma](vector-databases.md), [Meilisearch and Typesense](search-engines.md) |

A SQLite file, the cloud services reached over their vendor's API (BigQuery, Snowflake, Redshift, DynamoDB, Spanner, Firestore, Cosmos DB, Athena, Databricks, Pinecone, Algolia, Azure AI Search) and the connectors of the cloud platforms have no tunnel: their endpoints are public services. The [SSH connector](ssh.md) has its own jump host, and its Docker tools reach the host's Docker the ways Docker mode below does. Apache Cassandra and Neo4j don't offer a tunnel yet.

## Set up a connection

Open the connection's form and expand **SSH tunnel**:

- **SSH host** and **SSH port** (22 by default): the SSH server as this computer reaches it. A name from `~/.ssh/config` isn't read: enter the real host name or address. An empty SSH host means no tunnel.
- **SSH user**: a user that may forward ports. It needs no shell and no home directory.
- **SSH sign-in**: a private key file, a pasted private key (with its passphrase and an optional user certificate), a password, or a fresh certificate from a Vault SSH CA for each session. The secrets are stored encrypted like the connection's other credentials.
- **SSH host key**: the keys this connection trusts for the SSH server. Test connection fills them in after you compare the fingerprint; you can also paste `known_hosts` lines.
- **Allow legacy SSH algorithms**: `ssh-rsa` with SHA-1, CBC ciphers and `hmac-sha1`, for an old SSH server only.

The database's own fields don't change, but they now describe the database **as the SSH server sees it**. Its host name is resolved by the SSH server, so a name only the internal network knows works (`orders-db.internal`). `localhost` means the SSH server's own computer: a database that listens only there is reached as `localhost` and its port. A Docker service name resolves only for an SSH server that is itself a container in that network; for a server in Docker on the SSH server's computer, see [below](#a-server-in-docker-on-the-ssh-server).

TLS of the database still runs end to end inside the tunnel: the certificate is verified against the database's host name, never against the SSH server. For the connectors that speak HTTP, plain `http://` is allowed only to the SSH server's own computer (`localhost`, `127.0.0.1` or `::1`); use `https://` for any other host behind it, as you would without a tunnel.

### A server in Docker on the SSH server

When the server runs in a Docker container on the SSH server's computer and publishes no port, as a Compose project's database that only its application reaches, set **Server runs in Docker there** under **SSH tunnel** to one of the ways GateRook asks that computer's Docker where the container is:

- **Yes: ask Docker with docker system dial-stdio** runs that command, which the Docker CLI itself runs for an `ssh://` Docker host, on an exec channel of the tunnel's session. The SSH user needs a shell and access to Docker (root or the `docker` group).
- **Yes: ask Docker with sudo -n docker system dial-stdio** does the same through one sudoers rule, for a user outside the `docker` group.
- **Yes: ask a Docker API address on the SSH server** sends the requests to a Docker API on the SSH server's loopback, such as a read-only proxy of the Docker socket at `127.0.0.1:2375`. The SSH user needs no shell and no Docker access.

Then choose the **Docker network**, as `docker network ls` names it: Compose names a project's networks `<project>_<network>`, so the `db` network of the project `shop` is `shop_db`. You don't need to know it: once GateRook can sign in to the SSH server (after Test connection's **Trust**), the setup helper fills in the network where Host answers and lists the others with their containers. While it is empty, Test connection and calls say in which network Host answers.

Host and Port now describe the server **as its neighbours in that network see it**: Host is the container's name (`shop-db-1`), its Compose service (`db`) or its 12-character ID, and Port is its port inside the network (`5432`), not a published one. For each new connection GateRook asks Docker which running container in that network answers to the name, and opens the channel to that container's current address there. A container recreated with another address is found again: a lookup is reused for at most 30 seconds, and a channel to an address that no longer answers asks Docker again.

GateRook never guesses. The name must lead to exactly one running container: a name no container answers to fails with the names that do, and two answering containers (two Compose projects with a `db` service on a shared network) fail until Host names one of them. In Docker mode Host is never an address or `localhost`: set **Server runs in Docker there** to **No** to connect to one.

Docker is asked only these read requests: `GET /version`, `GET /networks/<network>`, `GET /networks?filters={"driver":["bridge"]}` and `GET /containers/json` filtered to running containers. Its answers also carry containers' command lines and labels, which can hold secrets: GateRook keeps only names, Compose labels, states, exposed ports and addresses, and logs, stores and shows none of the rest. Agents see none of it.

Test connection adds two checks after the sign-in: **ssh tunnel docker** (Docker's version, the network and how it was asked) and **ssh tunnel docker container** (the container the name led to and its address). With the Docker CLI, with or without sudo, it also says that the SSH user can use Docker, which is close to root; for a prod connection that is a warning. While Docker mode is on, the setup helper lists the SSH server's bridge networks, those where Host answers or with a container that looks like the connector's server first, and in the chosen one the names and ports of its running containers. Docker is never asked while Docker mode is off.

The connectors that speak HTTP may use plain `http://` to a container in Docker mode: a bridge network doesn't leave the SSH server's computer.

### Test connection and Trust

Test connection, and loading a server's databases, first connect to the SSH server. The first time, they stop and show the SSH server's key type and fingerprint: compare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server, then choose **Trust**. The key is saved with the connection and checked on every later connection; a key that changed or that `known_hosts` revokes stops the connection until you check the server and trust its new key yourself. Then the test signs in, and only after that does it reach the database through the tunnel: the checks **ssh tunnel host key** and **ssh tunnel sign-in** come before the database's own.

The trusted host key is your decision: an AI app's [connection import](ai-connection-import.md) can't set it, and an [endpoint share](development.md#endpoint-sharing) never carries it.

### Prepare the SSH server

- TCP forwarding must be allowed for the user: `AllowTcpForwarding yes` (or `local`) in `sshd_config`, or in a `Match User` block for that user only.
- If the server has `PermitOpen`, it must name the database's host and port as GateRook sends them.
- A Vault SSH CA role must allow the `permit-port-forwarding` extension, and the server must trust the CA (`TrustedUserCAKeys`). GateRook asks for a certificate with that extension only, for the principal you set (the SSH user by default), and names it `gw:<connection>:tunnel:<call>`.
- The user needs no shell: GateRook opens no session channel, only `direct-tcpip` channels to the one database. The exception is Docker mode with the Docker CLI: each lookup runs `docker system dial-stdio` (or `sudo -n docker system dial-stdio`) on one exec channel, and nothing else.

For [Docker mode](#a-server-in-docker-on-the-ssh-server):

- With the Docker CLI, the user is root or in the `docker` group, and `docker` is on the PATH of a non-interactive SSH session (a snap install keeps it in `/snap/bin`).
- With sudo, the user stays out of the `docker` group and has one sudoers rule for exactly the command, `deploy ALL=(root) NOPASSWD: /usr/bin/docker system dial-stdio`, and `Defaults:deploy !requiretty` where `requiretty` is set.
- With a Docker API address, a read-only proxy of the Docker socket listens on the SSH server's loopback (`127.0.0.1:2375`) and allows GET on `/version`, `/networks` and `/containers`, for example an HAProxy-based socket proxy with containers and networks on and everything else off. The user then needs neither a shell nor Docker access: `AllowTcpForwarding local` in a `Match User` block, with `AllowStreamLocalForwarding no`, `X11Forwarding no`, `AllowAgentForwarding no` and `PermitTTY no`, is enough. The proxy shows every container's list data (names, images, command lines, labels) to whoever holds the tunnel's credential.
- A `PermitOpen` must allow the database's port at the network's addresses, which change when a container is recreated: `PermitOpen 127.0.0.1:2375 *:5432` (`sshd_config` accepts `*` as the host; `permitopen` in `authorized_keys` doesn't).
- The database sees the connection from the network's gateway, the bridge's address on the SSH server's computer (such as `172.19.0.1`), not from this computer: an account limited by host needs that address or `%`.

## How it works

Each connection with a tunnel has one SSH session at a time, opened when a call needs it with that call's credentials and reused by the calls after it. A session is used for at most 10 minutes, or until 30 seconds before a Vault certificate ends, and closes after 5 minutes without channels. When the connection is changed or removed, new calls get a new session; connections still open on the old one finish on it for up to 15 minutes. A pooled database connection lives in its own channel of the session that opened it.

Every channel goes to exactly the database's host and port: a driver that asks for another address, such as a server's redirect to another node, is refused (`ssh-tunnel.target`). In Docker mode the channel goes to the address Docker gives for that name in the connection's network, on the same port. MongoDB is the exception: its driver connects to the members its replica set names, so its proxy opens a channel to each host and port the driver asks for. Addresses GateRook never connects to (cloud metadata, link-local and reserved addresses, and the metadata host names) are refused before the SSH server is asked, as written; a name is resolved by the SSH server and is its network's business.

How a driver gets its channels depends on what it accepts:

| Connectors | Transport on this computer |
| --- | --- |
| PostgreSQL, MySQL and MariaDB, SQL Server, Redis, the vector databases and search engines, the REST requests of OpenSearch and Elasticsearch | None: the driver's socket factory makes each socket a channel of the session, inside GateRook. |
| InfluxDB, Prometheus, Alertmanager, Trino, Loki, and OpenSearch's and Elasticsearch's other requests | An HTTP proxy on `127.0.0.1` for that tunnel, which forwards only to the server's host and port and only requests that carry its random token. |
| MongoDB | A SOCKS5 proxy on `127.0.0.1` for that tunnel, which asks for its random user name and password and connects to the hosts the driver asks for: the seeds you entered and the members of their replica set. |
| Oracle Database | A SOCKS5 listener on `127.0.0.1` that exists only while the driver connects, takes one connection to the database's host and port, and stops listening at once. The Oracle driver can't send a SOCKS password of its own. |

The proxies' tokens and passwords are made for each tunnel, kept in memory and never shown. Another process of the same OS account could still reach a short-lived listener or read the process's memory: the [OS account is the trust boundary](security.md#understand-connector-and-host-trust).

Approvals and Activity name the way in: `db.internal:5432/app via bastion.example.com:22`, in Docker mode `db:5432/app in Docker network shop_db via bastion.example.com:22`.

## When it fails

| Code | What happened |
| --- | --- |
| `ssh-tunnel.config` | The tunnel's settings are incomplete or invalid. |
| `ssh-tunnel.unreachable`, `ssh-tunnel.timeout` | This computer couldn't reach the SSH server, or it didn't answer in time. |
| `ssh-tunnel.auth` | The SSH server refused the sign-in. |
| `ssh.host-key-changed`, `ssh.host-key-revoked` | The SSH server's key isn't the one this connection trusts. Check the server before you trust another key. |
| `ssh-tunnel.forwarding` | The SSH server refused to forward: check `AllowTcpForwarding` and `PermitOpen`. |
| `ssh-tunnel.target` | The SSH server couldn't connect to the database's host and port, or a driver asked for another address. |
| `ssh-tunnel.blocked` | The database's address is one GateRook never connects to. |
| `ssh-tunnel.busy`, `ssh-tunnel.closed` | The SSH server had no channel left, or the session closed. Run the call again. |
| `ssh-tunnel.docker-access` | GateRook couldn't ask Docker: there is no `docker` command, the Docker socket refused the user, `sudo` asked for a password or a terminal, or the Docker API address didn't answer as Docker. |
| `ssh-tunnel.docker-network` | No Docker network is chosen yet (the message says where the host answers), there is no such network on the SSH server, or it isn't a local bridge network. |
| `ssh-tunnel.docker-name` | No running container in the network answers to the host, or the host is an address or `localhost` in Docker mode. |
| `ssh-tunnel.docker-ambiguous` | Several running containers answer to the host: enter one container's name. |
| `ssh-tunnel.docker-address` | The container has no address in the network, or its address isn't in the network's subnets. |
| `ssh-tunnel.docker-api` | Docker's answer was malformed, too large or too late. |

## Limits

- A `mongodb+srv://` connection string is looked up (SRV and TXT records) on this computer; the hosts it names are then reached through the tunnel.
- Oracle RAC's SCAN listeners and server-side redirects to other hosts don't work through a tunnel: name a listener that serves the database itself.
- The SQL Server driver resolves every host name on this computer. When it can't resolve the database's name, GateRook gives it `127.0.0.1`, still connects through the tunnel to the name you entered, and verifies the certificate against that name.
- Agents can't choose where a tunnel goes: the SSH server and the database are the connection's settings, and only a person changes them.
- Docker mode works with Docker Engine on Linux and its local bridge networks, the default `bridge` among them. Rootless Docker, Podman, Docker Desktop, Swarm overlay networks and macvlan or ipvlan networks keep containers' addresses out of the SSH server's own reach: publish the port on the host's loopback (`127.0.0.1:15432:5432`) and connect to `localhost` without Docker mode. A container with `network_mode: host` is reached as `localhost` too.
- In Docker mode the host is a container's name, Compose service or short ID. Other network aliases aren't looked up: only a container's full inspection returns them, together with its environment. A short ID of digits only is refused as an ambiguous address: use the name.
- Between a lookup and a connection, at most 30 seconds, a removed container's address could pass to another container of the same network that listens on the same port; the database's own sign-in still applies.

## Verify

`SshTunnelsIT` in the SSH connector runs an in-process SSH server that knows a database name this computer doesn't, and checks host-key trust, sign-in, sessions, channel pinning and the loopback proxies. `SshTunnelsDockerIT` adds a fake Docker to that server, answering `docker system dial-stdio` and a Docker API address, and checks Docker mode: names, recreated containers, refusals, the checks and hints, the setup helper, and that nothing of Docker's answers but the few fields GateRook uses goes anywhere. `PostgresTunnelIT` and `PrometheusTunnelIT` also reach their servers in Docker mode through it. Each connector has its own tunnel test against real servers or its fakes: `PostgresTunnelIT`, `MysqlTunnelIT`, `SqlServerTunnelIT`, `OracleTunnelIT`, `MongoTunnelIT`, `RedisTunnelIT`, `SearchTunnelIT` (OpenSearch, Elasticsearch and Loki's client), `InfluxTunnelIT`, `PrometheusTunnelIT`, `AlertmanagerTunnelIT`, `TrinoTunnelIT` and `StoreTunnelIT` (the vector databases and search engines). See [development](development.md) for the services and profiles they need.
