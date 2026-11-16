# Reach databases through an SSH tunnel

A database, search engine or metrics server that only a bastion host can reach can still be connected to GateRook: the connection goes through an SSH server, as `ssh -L` would, without a port opened for it on this computer and without any setup on the server beyond allowing TCP forwarding. The connection's credentials, tool modes, approvals and audit stay as they are; the SSH server only carries the bytes.

## Which connectors

| Category | Connectors |
| --- | --- |
| SQL databases | PostgreSQL and the services that use its connector (CockroachDB, YugabyteDB, Amazon Aurora and RDS, Cloud SQL, AlloyDB and the others in [compatible services](compatible-services.md)), MySQL and MariaDB, [SQL Server](sql-server.md), [Oracle Database](oracle.md) |
| Documents and key-value data | MongoDB, [Redis](redis.md) and Valkey |
| Data warehouses | [Trino and Presto](trino.md) |
| Metrics and time series | [Prometheus](prometheus.md) and the services that speak its API, [InfluxDB](influxdb.md) |
| Search and logs | OpenSearch, Elasticsearch, Loki |
| Vector databases and search engines | [Qdrant, Milvus, Weaviate, Chroma](vector-databases.md), [Meilisearch and Typesense](search-engines.md) |

A SQLite file, the cloud services reached over their vendor's API (BigQuery, Snowflake, Redshift, DynamoDB, Spanner, Firestore, Cosmos DB, Athena, Databricks, Pinecone, Algolia, Azure AI Search) and the connectors of the cloud platforms have no tunnel: their endpoints are public services. The SSH connector has its own jump host. Apache Cassandra and Neo4j don't offer a tunnel yet.

## Set up a connection

Open the connection's form and expand **SSH tunnel**:

- **SSH host** and **SSH port** (22 by default): the SSH server as this computer reaches it. A name from `~/.ssh/config` isn't read: enter the real host name or address. An empty SSH host means no tunnel.
- **SSH user**: a user that may forward ports. It needs no shell and no home directory.
- **SSH sign-in**: a private key file, a pasted private key (with its passphrase and an optional user certificate), a password, or a fresh certificate from a Vault SSH CA for each session. The secrets are stored encrypted like the connection's other credentials.
- **SSH host key**: the keys this connection trusts for the SSH server. Test connection fills them in after you compare the fingerprint; you can also paste `known_hosts` lines.
- **Allow legacy SSH algorithms**: `ssh-rsa` with SHA-1, CBC ciphers and `hmac-sha1`, for an old SSH server only.

The database's own fields don't change, but they now describe the database **as the SSH server sees it**. Its host name is resolved by the SSH server, so a name only the internal network knows works (`orders-db.internal`, a Docker service name). `localhost` means the SSH server's own computer: a database that listens only there is reached as `localhost` and its port.

TLS of the database still runs end to end inside the tunnel: the certificate is verified against the database's host name, never against the SSH server. For the connectors that speak HTTP, plain `http://` is allowed only to the SSH server's own computer (`localhost`, `127.0.0.1` or `::1`); use `https://` for any other host behind it, as you would without a tunnel.

### Test connection and Trust

Test connection, and loading a server's databases, first connect to the SSH server. The first time, they stop and show the SSH server's key type and fingerprint: compare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server, then choose **Trust**. The key is saved with the connection and checked on every later connection; a key that changed or that `known_hosts` revokes stops the connection until you check the server and trust its new key yourself. Then the test signs in, and only after that does it reach the database through the tunnel: the checks **ssh tunnel host key** and **ssh tunnel sign-in** come before the database's own.

The trusted host key is your decision: an AI app's [connection import](ai-connection-import.md) can't set it, and an [endpoint share](development.md#endpoint-sharing) never carries it.

### Prepare the SSH server

- TCP forwarding must be allowed for the user: `AllowTcpForwarding yes` (or `local`) in `sshd_config`, or in a `Match User` block for that user only.
- If the server has `PermitOpen`, it must name the database's host and port as GateRook sends them.
- A Vault SSH CA role must allow the `permit-port-forwarding` extension, and the server must trust the CA (`TrustedUserCAKeys`). GateRook asks for a certificate with that extension only, for the principal you set (the SSH user by default), and names it `gw:<connection>:tunnel:<call>`.
- The user needs no shell: GateRook never opens a session channel, only `direct-tcpip` channels to the one database.

## How it works

Each connection with a tunnel has one SSH session at a time, opened when a call needs it with that call's credentials and reused by the calls after it. A session is used for at most 10 minutes, or until 30 seconds before a Vault certificate ends, and closes after 5 minutes without channels. When the connection is changed or removed, new calls get a new session; connections still open on the old one finish on it for up to 15 minutes. A pooled database connection lives in its own channel of the session that opened it.

Every channel goes to exactly the database's host and port: a driver that asks for another address, such as a server's redirect to another node, is refused (`ssh-tunnel.target`). MongoDB is the exception: its driver connects to the members its replica set names, so its proxy opens a channel to each host and port the driver asks for. Addresses GateRook never connects to (cloud metadata, link-local and reserved addresses, and the metadata host names) are refused before the SSH server is asked, as written; a name is resolved by the SSH server and is its network's business.

How a driver gets its channels depends on what it accepts:

| Connectors | Transport on this computer |
| --- | --- |
| PostgreSQL, MySQL and MariaDB, SQL Server, Redis, the vector databases and search engines, the REST requests of OpenSearch and Elasticsearch | None: the driver's socket factory makes each socket a channel of the session, inside GateRook. |
| InfluxDB, Prometheus, Trino, Loki, and OpenSearch's and Elasticsearch's other requests | An HTTP proxy on `127.0.0.1` for that tunnel, which forwards only to the server's host and port and only requests that carry its random token. |
| MongoDB | A SOCKS5 proxy on `127.0.0.1` for that tunnel, which asks for its random user name and password and connects to the hosts the driver asks for: the seeds you entered and the members of their replica set. |
| Oracle Database | A SOCKS5 listener on `127.0.0.1` that exists only while the driver connects, takes one connection to the database's host and port, and stops listening at once. The Oracle driver can't send a SOCKS password of its own. |

The proxies' tokens and passwords are made for each tunnel, kept in memory and never shown. Another process of the same OS account could still reach a short-lived listener or read the process's memory: the [OS account is the trust boundary](security.md#understand-connector-and-host-trust).

Approvals and Activity name the way in: `db.internal:5432/app via bastion.example.com:22`.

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

## Limits

- A `mongodb+srv://` connection string is looked up (SRV and TXT records) on this computer; the hosts it names are then reached through the tunnel.
- Oracle RAC's SCAN listeners and server-side redirects to other hosts don't work through a tunnel: name a listener that serves the database itself.
- The SQL Server driver resolves every host name on this computer. When it can't resolve the database's name, GateRook gives it `127.0.0.1`, still connects through the tunnel to the name you entered, and verifies the certificate against that name.
- Agents can't choose where a tunnel goes: the SSH server and the database are the connection's settings, and only a person changes them.

## Verify

`SshTunnelsIT` in the SSH connector runs an in-process SSH server that knows a database name this computer doesn't, and checks host-key trust, sign-in, sessions, channel pinning and the loopback proxies. Each connector has its own tunnel test against real servers or its fakes: `PostgresTunnelIT`, `MysqlTunnelIT`, `SqlServerTunnelIT`, `OracleTunnelIT`, `MongoTunnelIT`, `RedisTunnelIT`, `SearchTunnelIT` (OpenSearch, Elasticsearch and Loki's client), `InfluxTunnelIT`, `PrometheusTunnelIT`, `TrinoTunnelIT` and `StoreTunnelIT` (the vector databases and search engines). See [development](development.md) for the services and profiles they need.
