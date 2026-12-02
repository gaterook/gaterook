# Control AI access to Cloudflare

GateRook's MCP Firewall lets AI apps read a Cloudflare account — zones and DNS records, Workers with their logs and KV, D1 databases, Pages, security and traffic analytics, tunnels and Logpush jobs — and holds every change for your review: a DNS record, a cache purge, a Worker deployment, a KV value, D1 data or schema, a Pages retry or rollback. The API token's permissions remain the boundary; GateRook's checks narrow what agents may ask for within them. The [security model](security.md) explains execution controls, explicit Bypass, and the append-only, tamper-evident audit trail.

## Connect with an API token

The built-in **Cloudflare** connector (`cloudflare`) calls Cloudflare's v4 API and its GraphQL Analytics API at `https://api.cloudflare.com/client/v4` over HTTPS. There is no Cloudflare SDK in GateRook. Agents never pass a URL, GraphQL text or Worker code, and the SQL they give the D1 tools is sent only after GateRook [read it](#d1-statements): GateRook builds every request from checked arguments, redirects are never followed and no proxy is used.

- **Account ID**: the 32-character ID of the account. Workers, Workers Logs, KV, D1, Pages, tunnels and account Logpush jobs are read in this account, and every zone a call reaches must belong to it.
- **Zones**: the zone names agents may use, such as `example.com`. Empty: every zone of the account that the token can see. Agents name a zone by name or by its ID; a zone outside the list is refused before any request about it.
- **API token**: a user or account API token, stored encrypted in GateRook. Create it under **My Profile → API Tokens** or **Manage Account → Account API Tokens**, limited to this account and the zones you list. The Global API Key is not accepted.

Give the token read permissions for the families agents should read, and add an Edit permission only for the changes you want agents to be able to request:

| Tools | Permission |
| --- | --- |
| `cloudflare_zones` | Zone · Zone · Read |
| `cloudflare_dns_records`, `cloudflare_dns_change` | Zone · DNS · Read; DNS · Edit to change records |
| `cloudflare_cache_purge` | Zone · Cache Purge · Purge |
| `cloudflare_analytics` | Zone · Analytics · Read |
| `cloudflare_logpush_jobs` | Account or Zone · Logs · Edit: Cloudflare requires it to list jobs, and GateRook only reads them |
| `cloudflare_workers`, `cloudflare_workers_deploy` | Account · Workers Scripts · Read; Edit to deploy. Routes need Zone · Workers Routes · Read |
| `cloudflare_workers_logs` | Account · Workers Observability · Edit: Cloudflare requires it to run log queries |
| `cloudflare_kv`, `cloudflare_kv_change` | Account · Workers KV Storage · Read; Edit to write or delete values |
| `cloudflare_d1`, `cloudflare_d1_execute` | Account · D1 · Read; D1 · Edit to change data or schema. D1 · Read doesn't keep a query read-only: [GateRook's reading of the statement](#d1-statements) does |
| `cloudflare_pages`, `cloudflare_pages_deployment` | Account · Cloudflare Pages · Read; Edit to retry or roll back |
| `cloudflare_tunnels` | Account · Cloudflare Tunnel · Read |

**Test connection** verifies the token (`/user/tokens/verify`, or `/accounts/{id}/tokens/verify` for an account token) and lists the accounts and the zones of the account it can see. It then reads once per family — DNS, Workers, KV, D1, Pages, tunnels, Logpush, analytics — and reports which tools will work. When the token may read its own policies, it reports the Edit permissions it holds: a token that can change resources is a warning on prod, and one that can create API tokens is a danger. A token that expires within two weeks is a warning. Health verifies the token. The zones the test found are recorded, so a zone given by ID is checked against the list before any request.

While you fill in the form, it takes the account ID from a pasted dashboard link or from `CLOUDFLARE_ACCOUNT_ID`, and says when a token is the Global API Key or carries `Bearer`. Once the form holds a token, it lists the accounts the token can see, filling in Account ID when the token sees only one, and the zones of the account, with a note for each list the token may not read.

## Read the account

| Tool | What it reads | Default mode |
| --- | --- | --- |
| `cloudflare_zones` | The account's zones with status, plan and name servers; or one zone with its DNSSEC status | Read only |
| `cloudflare_dns_records` | A zone's records, filtered by type, name, content, search or proxied; or one record | Read only |
| `cloudflare_workers` | Workers; one Worker's settings and bindings; its versions and deployments; a zone's Worker routes; custom domains | Read only |
| `cloudflare_workers_logs` | Workers Logs: events of one Worker or all, by time, text and field filters, or their count by fields | Read only |
| `cloudflare_kv` | KV namespaces, the keys of one (named by its ID or its title), and the value of one key (text, up to 64 KB) | Read only |
| `cloudflare_d1` | D1 databases; one database's details; its tables, views, indexes and triggers with their `CREATE` statements; one statement that reads, with its parameters | Read only |
| `cloudflare_pages` | Pages projects, one project, its deployments, one deployment, and a deployment's build log | Read only |
| `cloudflare_analytics` | Security events (WAF, rate limiting and the rest), their count by dimension, and HTTP requests by dimension, through the GraphQL Analytics API | Read only |
| `cloudflare_tunnels` | Cloudflare Tunnels with their status and connections, one tunnel's connectors, a remotely managed tunnel's ingress rules | Read only |
| `cloudflare_logpush_jobs` | The Logpush jobs of the account or a zone: dataset, destination, last success and last error | Read only |

Record names may be written as Cloudflare reads them: `www.example.com`, `www` in the zone, or `@` for the zone itself. Lists page with `page` (KV keys and Workers Logs with `cursor`), and an answer larger than the call may return is cut and says so.

- **Workers Logs** queries are GateRook's own: `from` (default `-1h`) and `to`, `search` (text or an RE2 expression), up to ten field filters such as `{"key": "$metadata.statusCode", "operation": "gte", "value": 500}`, and `view: count` with `groupBy`. They are sent as dry runs, so they aren't saved among the account's queries. Workers Logs keeps events for at most seven days; the environment's longest log range applies too.
- **Analytics** queries are GateRook's own too, one fixed template per dataset (`firewallEventsAdaptive`, `firewallEventsAdaptiveGroups`, `httpRequestsAdaptiveGroups`), with dimensions from a fixed list and filter values written as GraphQL string literals. Counts of the adaptive datasets are sampled estimates on busy zones, and how far back a zone can be read depends on its plan.
- **Build logs** of Pages show the last lines within the environment's line limit.
- **D1 databases** are named by uuid or by name. Rows of a query come back as a table within the call's row limit, response size and cell size, and the core masks them like any other result. The answer reports D1's `meta`: rows read and written, and the duration. The `tables` view reads `sqlite_schema` without Cloudflare's own `_cf_` tables and SQLite's automatic indexes; the `num_tables` of a database's details is Cloudflare's count, which its reference says is no longer accurate.

### D1 statements

D1's HTTP API runs whatever SQL the token may run. Cloudflare's reference accepts D1 · Read, and even D1 Metadata Read, for its query endpoints and doesn't say that D1 then refuses a statement that writes, so the token can't keep a query read-only. GateRook reads each statement itself, by its tokens in SQLite's dialect, before anything is sent, and that reading is the boundary of `cloudflare_d1`:

- The tokens are SQLite's: strings in single quotes with `''` doubled; names in double quotes or backticks with the quote doubled, or in square brackets; `--` and `/* */` comments; blob literals `X'…'`; the parameters `?` and `?NNN`. A keyword is a word outside all of these, in any case.
- What can't be read with certainty is refused: an open string, name or comment, a comment inside a comment, control or invisible characters anywhere, a character outside ASCII outside quotes and comments, named parameters (`:name`, `@name`, `$name`), a `$` inside a name.
- A read is one `SELECT`, `WITH … SELECT` or `VALUES`, `EXPLAIN` or `EXPLAIN QUERY PLAN` of one of those, or `PRAGMA name(argument)` of `table_info`, `table_xinfo`, `table_list`, `index_list`, `index_info`, `index_xinfo` or `foreign_key_list`. More than one statement is refused.
- None of `INSERT`, `UPDATE`, `DELETE`, `REPLACE`, `CREATE`, `DROP`, `ALTER`, `ATTACH`, `DETACH`, `VACUUM`, `REINDEX`, `ANALYZE`, `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE` and `PRAGMA` may stand anywhere in a read as a keyword, since in SQLite a `WITH` may come before a write; `replace(…)` is the function and stays allowed. A name spelled like one of these words is quoted: `"release"`.
- `load_extension`, `writefile`, `readfile`, `edit` and `fts3_tokenizer` are never called, also under a quoted name.
- Values go in `params`, one per `?`, as text, numbers, booleans or null. They are sent as D1's `params` and never written into the statement.

If D1 reports that a statement GateRook read as a read wrote rows or changed the database, the answer says so first, so that the agent tells the person.

`cloudflare_d1_execute` takes `INSERT`, `REPLACE`, `UPDATE`, `DELETE`, and `CREATE`, `ALTER` and `DROP` of tables, indexes, views and triggers (an FTS5 virtual table too), read by the same tokens. A trigger's `BEGIN … END` holds its own semicolons and ends at the `END` that follows one. One statement may take `params`; up to 20 statements separated by semicolons are sent as one D1 batch, each as written, without parameters. `ATTACH`, `DETACH`, `VACUUM` and `PRAGMA` are refused wherever they stand, and so are transaction control, reads (they go to `cloudflare_d1`), a `WITH` before a change, and the functions above.

## Review exact changes

| Tool | What it changes | Default mode |
| --- | --- | --- |
| `cloudflare_dns_change` | Creates a record, updates only the fields given, or deletes a record | Approval |
| `cloudflare_cache_purge` | Purges up to 30 files (full URLs), Cache-Tag values, prefixes (host and path) or host names of a zone, or everything | Approval |
| `cloudflare_workers_deploy` | Deploys versions that already exist: one at 100 percent to roll back or promote it, or two that add up to 100 for a gradual rollout | Approval |
| `cloudflare_kv_change` | Writes one KV value (text of up to 64 KB, with an optional expiration of at least 60 seconds and metadata of up to 1 KB), or deletes a key | Approval |
| `cloudflare_d1_execute` | Runs one statement that changes D1 data or schema, with its parameters, or up to 20 as one batch ([what it takes](#d1-statements)) | Approval |
| `cloudflare_pages_deployment` | Retries a deployment, or rolls production back to an earlier successful production deployment | Approval |

The approval shows the exact HTTP request — method, URL with the zone's, namespace's or database's ID, and the body — with the token as `‹masked›`, and what it changes, read from Cloudflare when the request is prepared:

- a DNS change shows the record before and after, and for a new record the records already at that name, with a warning when a CNAME would share its name;
- a purge of everything warns that the origin serves every request until the cache fills again;
- a deployment shows the deployment that serves traffic now and each version's number, date and message;
- a KV write shows whether the key exists now, with its size, expiration and metadata and the start of its value, masked like an answer, and warns when the write drops the key's metadata or expiration: a put replaces all three. The value of a key named like a credential is neither read nor shown;
- a D1 change shows the database and every statement as written. An `UPDATE` or `DELETE` without `WHERE` and a `DROP` are flagged, and for those and a `DROP TABLE` the table's rows are counted first with a `SELECT COUNT(*)` that GateRook writes, which changes nothing (up to three tables);
- a Pages rollback shows the production deployment that is live now and the one that becomes live.

Each change takes an optional `note` in which the agent says why it asks; the approval shows it as unverified, and it is never part of the request.

What runs is the approved request, built again from the call and compared with what was approved first. An update or deletion of a record runs only if the record's `modified_on` is still the one the approval showed, a Worker deployment only if no other deployment happened since, a Pages rollback only while production is still the deployment the approval showed, a KV write or delete only while the key's existence, expiration, metadata and value (its first MiB; for a key named like a credential, all but the value) are those the approval showed, and D1 statements only while the tables counted for the approval hold the same number of rows; otherwise nothing is sent and the agent is asked to read again. A D1 change reports D1's `meta` of each statement: changes, `last_row_id`, rows written, duration. A delete of a key that doesn't exist, or a put of what the key already holds, needs no approval: the agent hears that nothing would change. Every URL, prefix and host name of a purge must be in the zone. A change is never retried: a lost answer, or a server error once the request was sent, is reported as an unknown outcome, to check before trying again.

## What GateRook masks and refuses

Before the core's masker sees an answer, the connector masks values that Cloudflare returns as plain configuration but that are usually secrets:

- Worker bindings: the text of `secret_text`, the key of `secret_key`, and the text of `plain_text` or the value of `json` whose name looks like a credential (`API_KEY`, `DATABASE_URL`, `SESSION_SECRET`);
- Pages environment variables: every `secret_text` value and `plain_text` values named like a credential, and the Web Analytics token;
- Logpush destinations: credentials in their query (`secret-access-key`, `header_Authorization`, a SAS `sig`) and long opaque path segments, keeping the scheme, bucket or host and harmless options;
- credentials in the query of request URLs in logs and security events, such as `?token=`;
- everywhere, text under keys that name a secret, such as `token`, `tunnel_secret` or `password`.

GateRook never reads Worker script code, Worker secrets, tunnel or management tokens, Pages upload tokens, or values of KV keys named like credentials (`*token*`, `*secret*`, `.env`, `*.pem` and similar). Rows of D1 are data like any result, masked by the core. R2 objects stay outside this connector: the [S3-compatible connector](s3.md) reads and writes them. Cloudflare's own remote MCP server runs generated code in its `execute` tool, so GateRook can't classify those calls one by one; its [verified profile](mcp-servers.md#verified-profiles-for-cloud-platforms) starts `execute` in Approval.

GateRook takes a share of the account's API budget per minute (Cloudflare allows 1,200 requests per five minutes for each user, shared with the dashboard and other tools) and refuses a call when it is used up.

## Verification limits

No Cloudflare account was used to build or test this connector. Against api.cloudflare.com only the answers to a token it doesn't know were checked: the v4 error envelope, 401 with code 1000 from both token verification endpoints, 403 with code 9109 from a zone list, and 401 with code 10000 from the GraphQL endpoint. The tests run against a fake of the v4 API and the GraphQL endpoint and check the requests, the zone checks, masking, paging, approvals, the checks before a change runs, refusals and error mapping. Request shapes follow Cloudflare's published OpenAPI schemas (`github.com/cloudflare/api-schemas`, November 2026). How Cloudflare itself behaves is not verified: the GraphQL field and filter names of each dataset and which plans may read how far back, the answers of Workers Logs queries, the order of a Worker's deployments, the permission group names a token's policies use, how the two token verification endpoints treat each other's tokens, and Cloudflare's error codes. JVM checks do not establish native-image or installer compatibility.

The KV and D1 tools follow the same schemas and Cloudflare's API reference: for KV, the single-key `PUT` and `DELETE` of a value, the `multipart/form-data` fields `value` and `metadata` and the `expiration_ttl` query parameter of a write, the `expiration` header of a value, the key list's `prefix`, a namespace's `supports_url_encoding`, and the permission groups each endpoint accepts; for D1, the list and details of databases, the `raw` and `query` endpoints with `sql`, `params` and `batch`, their `meta`, and the groups that accept a query (D1 Read among them). The statement reader follows SQLite's documentation of comments, quoted names and strings, blob literals and parameter numbering. Not verified against Cloudflare: that D1 binds parameters other than text (the reference types `params` as text), whether D1 refuses a statement that writes when the token has only D1 Read, that a REST batch applies as one transaction as the Workers `batch()` does, how a raw result carries a blob, whether a query is served by a read replica when read replication is on, and the exact answers of KV's key list. KV is eventually consistent: a change made elsewhere less than about a minute before a write may not be visible to the checks that run before it.

Cloudflare documents its [API](https://developers.cloudflare.com/api/), [API tokens](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) and [their permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/), [Workers KV](https://developers.cloudflare.com/kv/), [D1](https://developers.cloudflare.com/d1/), [the GraphQL Analytics API](https://developers.cloudflare.com/analytics/graphql-api/), [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), [Worker deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/), [purging the cache](https://developers.cloudflare.com/cache/how-to/purge-cache/) and [rate limits](https://developers.cloudflare.com/fundamentals/api/reference/limits/).

## Queues and resource metadata

`cloudflare_queues` lists the configured account's queues. To send one text message, pass the immutable queue ID and message to `cloudflare_queue_send`. The approval shows the destination and complete request. Consumers may process it immediately.

`cloudflare_hyperdrive` lists configuration metadata. `cloudflare_durable_objects` lists namespaces, or object IDs inside a named namespace. `cloudflare_zone_security` resolves the zone against the connection's allowlist and returns a scalar zone setting or WAF rule IDs, actions, descriptions and enablement for one phase. Hyperdrive origin credentials, object contents and WAF rule literals are excluded from these responses.
