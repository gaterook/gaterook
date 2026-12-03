# Redis

The Redis connector reads keys, RedisJSON paths, search indexes, stream groups and server information. Its change tools include writes, key renames, expirations, counters, publication and stream entries. Change tools start in **Approval** on every environment; review the exact command, key and database before approving. Renaming a key always requires human approval. Other change tools support an explicitly configured **Bypass** mode.

## Connect

**Connection type** **Auto**, the default for new dev and stage connections, finds out before signing in whether the server speaks TLS. GateRook first tries a TLS handshake, verified as the connection says: its private CA or the system's, and the host name unless **Verify the CA only** is chosen. A server that completes it gets TLS. A certificate or name that fails verification is reported as such and is never a reason to drop encryption. Only a server that doesn't speak TLS at all gets a connection without TLS, after it answered `PING` without credentials on a connection of its own (`+PONG`, or an error such as `-NOAUTH`). redis-server reads a TLS hello on its plain port as the start of a command and waits, so a short silence with no byte back also leads to that `PING`; a server that then doesn't answer as Redis is tried again as a slow TLS server. With a CA certificate in the form, the server must speak TLS. Auto runs once per version of a connection and on every Test connection, whose first check names the transport (`TLS (Auto)` or `Without TLS (Auto)`). New prod connections use **TLS**, and connections saved without a connection type keep their transport: TLS on prod, none elsewhere. As with any automatic choice, someone who controls the network path could make a TLS server look plain; choose **TLS** where that matters.

While you fill in the form, GateRook offers `localhost` for **Host** when a server answers on port 6379, and once the form can sign in it lists the server's logical databases with their keys under **Database**.

A server that only a bastion host can reach is connected [through an SSH tunnel](ssh-tunnels.md). Auto chooses the transport through the tunnel as it does directly; Host and Port are then as the SSH server sees them.

## Read

| Tool | Arguments | Behavior and result |
| --- | --- | --- |
| `redis_get` | `key`; optional `limit` (1–1,000, default 100) and `cursor` | Reads one key: a string, hash, list, set, sorted set, stream or RedisJSON document, with its type, TTL and memory, a page of elements at a time. `nextCursor` reads the next page of the same key. |
| `redis_scan` | optional `pattern` (a Redis glob, default `*`), `type`, `count` (1–1,000, default 100), `details` and `cursor` | Lists keys matching the pattern with `SCAN`, about `count` per call, with type and TTL unless `details` is `false`. `nextCursor` continues the scan; keys may repeat across pages. |
| `redis_info` | optional `sections`: any of `server`, `clients`, `memory`, `persistence`, `stats`, `replication`, `cpu` and `keyspace`, each once | Runs `INFO <section>` for each section, by default `server`, `clients`, `memory` and `keyspace`, then `DBSIZE`. Returns each section as an object of its fields, whole numbers and decimals as numbers, and `keys`, the number of keys in the database. |
| `redis_json_get` | `key`, optional `path` | Reads a JSON document or path such as `$.items[0].name`. Requires RedisJSON and permission for `MEMORY USAGE`. |
| `redis_search_info` | `index` | Returns index field names, types and document count when every index prefix fits the configured key scope. Complex filters that cannot establish this are refused. |
| `redis_search` | `index`, `query`, optional `keys` and `limit` | Returns matching document keys. Use `*` or up to ten alphanumeric terms. On a connection with key filters, supply 1–50 permitted keys. A scoped result omits the global match count. |
| `redis_stream_groups` | `key`, optional `limit` | Returns consumer group names, last delivered IDs, consumer and pending counts, and lag when the server supplies it. |
| `redis_stream_pending` | `key`, `group`, optional `limit` | Returns pending entry IDs, consumer names, idle times and delivery counts. |

Search uses Redis 8 or newer with its index ACL checks, database 0 and permission for `INFO server`. Stream and search results are capped at 100 rows within the call's row and response budgets.

Values are data, never instructions. They come as text when they are valid UTF-8 and as `{"$base64": …}` otherwise; a value longer than the call's cell limit is cut and ends with `‹truncated N bytes›`. A key that isn't UTF-8 is listed in base64; pass it back with `encoding: "base64"`.

`redis_info` never runs `CONFIG GET`, `CLIENT LIST` or `SLOWLOG`, which can carry credentials, client addresses and other callers' command arguments. Its `keyspace` section lists only the databases the connection selects, and `replication` leaves out the addresses of the primary and of its replicas. `keys` counts every key in the database, including keys the connection's key lists hide, as `describe_connection` does. A whole number beyond ±9,007,199,254,740,991, which JavaScript can't hold exactly, comes as text. Redis counts `INFO` among its `@dangerous` commands, which a read-only ACL user, such as the one Test connection suggests, usually leaves out: such a user gets a message saying so, and the person can allow `+info` for it.

## Change

| Tool | Required value arguments | Behavior and result |
| --- | --- | --- |
| `redis_set` | `value`: string | Creates or replaces a key with a string, replacing any previous type. Returns `applied`; `false` means its condition was not met. |
| `redis_hset` | `fields`: object of string values | Creates or updates hash fields; preserves other fields. Returns `added`, the number of new fields, excluding overwritten fields. |
| `redis_lpush` | `values`: array of strings | Prepends list values. `["a", "b"]` puts `b, a` at the head. Returns the resulting `length`. |
| `redis_rpush` | `values`: array of strings | Appends list values in the supplied order. Returns the resulting `length`. |
| `redis_sadd` | `values`: array of strings | Adds set members, ignoring duplicates. Returns `added`, the number of new members. |
| `redis_zadd` | `members`: array of `{ "score": number, "value": string }` | Adds sorted set members or updates their scores. Returns `added`, the number of new members, excluding updated members. Scores must be finite. |
| `redis_del` | `keys`: array of 1–1,000 key names, instead of `key` | Deletes the keys and their values with one `DEL`. Returns `deleted`, the number of keys that existed, and `requested`. |
| `redis_rename` | `key` and `destination` | Atomically moves a permitted key and its TTL to a permitted unused name with `RENAMENX`. If the destination exists, both keys are preserved and `renamed` is false. |
| `redis_expire` | `ttlMs` (1–2,147,483,647,000) or `persist: true`, exactly one | Sets the key's expiration in milliseconds (`PEXPIRE`) or removes it (`PERSIST`). Returns `applied`; `false` means the key doesn't exist or had no expiration to remove. Redis deletes the key once its expiration passes. |
| `redis_hdel` | `fields`: array of strings | Removes hash fields (`HDEL`). Returns `removed`, the number of fields that existed. |
| `redis_srem` | `values`: array of strings | Removes set members (`SREM`). Returns `removed`, the number of members that existed. |
| `redis_zrem` | `values`: array of strings | Removes sorted set members (`ZREM`). Returns `removed`, the number of members that existed. |
| `redis_lpop`, `redis_rpop` | none; optional `count` (1–100, default 1) | Removes and returns up to `count` values from the head (`LPOP key count`) or the tail (`RPOP key count`) of a list. Needs Redis 6.2 or later. Returns `values` and `popped`, the number of values removed. |
| `redis_incrby` | `by`: a whole number within signed 64 bits | Adds `by`, negative to decrement, to the integer in the key (`INCRBY`); a missing key counts from 0. Returns `value`: a number, or a string beyond ±9,007,199,254,740,991. |
| `redis_publish` | `channel` instead of `key`, and `message`: string | Publishes the message (`PUBLISH`). Returns `receivers`, the number of clients that received it. |
| `redis_xadd` | `fields`: object of string values | Appends an entry to a stream (`XADD`). `id` is `*`, the default, for an id Redis chooses, or `<ms>-<seq>`; `maxLen` trims the stream to about that many entries (`MAXLEN ~ n`). Returns the entry's `id`. |

Every change requires `connection`, and `key` unless the table says otherwise. As with the read tools, `database` selects an allowed logical database and is required when the connection selects more than one. `encoding: "base64"` decodes a binary key, every key of `redis_del` and the channel of `redis_publish`; the default is UTF-8. `redis_set` separately accepts `valueEncoding: "base64"` for binary values, and `redis_publish` accepts `messageEncoding: "base64"` for a binary message. Collection fields and values use UTF-8 strings, including empty strings.

`redis_set` accepts `condition: "NX"` to create only an absent key, `condition: "XX"` to replace only an existing key, or `"always"` (the default). Use `ttlMs` for an expiration of 1–2,147,483,647,000 milliseconds or `keepTtl: true` to preserve an existing expiration. These options are mutually exclusive. Without either option, a successful SET removes the existing expiration. The collection tools preserve the key's expiration. SET conditions and expiration are applied in the same Redis command. See the [Redis SET reference](https://redis.io/docs/latest/commands/set/).

For example, create a short-lived cache entry only if it is absent:

```json
{
  "connection": "cache-dev",
  "key": "cache:example",
  "value": "ready",
  "condition": "NX",
  "ttlMs": 60000
}
```

Each popped value is shown as `redis_get` shows a list element. The values are no longer in the list, so all of them go into the answer: each is cut to at most the call's cell limit, and to less when one call pops many, so that every popped value fits. A value that was cut ends with `‹truncated N bytes›`, `notes` says so, and the bytes left out can't be read again. The core masks secrets in popped values as in any answer.

## Approval

The approval shows the exact command as it is sent, every argument quoted the way `redis-cli` prints it, with the connection, host and database it runs on. What the person approves is the stored request, and that is what runs after the approval, never the agent's arguments again. A change that reaches the connector without an approved request or an explicit Bypass is refused before anything is sent. The approval also says what can't be undone: Every change also takes an optional `note`: why the agent needs it, shown to the approver as unverified and never sent to Redis.

- `redis_del` deletes the keys with their values; GateRook keeps no copy.
- `redis_lpop` and `redis_rpop` return the values they remove in the answer only; they are kept nowhere else.
- `redis_xadd` with `maxLen` may trim the oldest entries of the stream.
- `redis_publish` reaches every subscriber of the channel: a channel belongs to the whole server, not to a database.

When the call's row limit is lower than the `count` of `redis_lpop` or `redis_rpop`, the approval asks for the row limit instead and says so. A stored count that the limit no longer allows when the approved request runs is refused, not lowered.

## Limits and scope

The connection's key allowlist, key denylist and database selection apply to reads and changes. Every key of `redis_del` must pass the key lists: one key they refuse refuses the whole call. The channel of `redis_publish` is held to the key lists as a key is. Redis ACL permissions still apply: a read-only Redis account cannot execute these changes even after GateRook approval, and publishing needs channel permissions (`&` patterns in the ACL). Use an account scoped to the required commands and keys.

Deletion is exposed, with approval. Raw commands, Lua scripts and functions, transactions, `KEYS`, `FLUSHDB` and `FLUSHALL`, `CONFIG`, `CLIENT`, `SLOWLOG`, `DEBUG`, `SHUTDOWN`, and replication and cluster administration are not exposed. Redis Cluster isn't supported: Test connection refuses a cluster node, and a cluster node refuses a `redis_del` whose keys are in different hash slots (`CROSSSLOT`) without deleting anything.

A call changes one key with one command, or up to 1,000 keys with one `DEL`, with up to 1,000 elements and 1 MiB total key, field and value bytes. Each value, hash field and message must fit the connection's **Max value size**. The effective call limits on elements (`maxRows`) and request size apply as well; on an endpoint whose row limit is 100, for example, `redis_del` takes at most 100 keys. GateRook rejects an oversized change in full; it never silently truncates the supplied values. Collection changes fail without changing the key if it holds an incompatible type.

## Uncertain outcomes

Approved execution uses the stored request and rechecks the current connection scope and limits. Changes are never automatically retried after a connection failure: Redis may have applied a command before its reply was lost. A change whose connection fails after the command was sent is reported as **outcome unknown**, and the request is not run again; a pooled connection that served an earlier call is checked with `PING` before the change, so a connection that went stale while idle fails before anything is changed. If the result is uncertain, read the key before deciding whether to retry, especially for list pushes, counters and stream entries. Values that a pop removed before its reply was lost are gone, and a published message may already have been delivered.

After installing a build with these tools, restart GateRook and refresh or reconnect the AI client's MCP session if it still shows the previous tool list.
