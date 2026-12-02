# Control AI access to CockroachDB

CockroachDB speaks PostgreSQL's wire protocol, so GateRook connects to it with the built-in **PostgreSQL** connection type and applies the same MCP Firewall controls: bounded reads in read-only transactions, and every change held for your review. The [security model](security.md) explains execution controls, explicit Bypass, and the append-only, tamper-evident audit trail.

## Connect

Add a **PostgreSQL** connection with the cluster's host, port (`26257` by default) and database, and a SQL user with a password. Keep TLS verified: **Auto**, the default for new dev and stage connections, verifies the certificate and host name as **verify-full** does when the cluster offers TLS, so paste the cluster's CA certificate under **Advanced** (CockroachDB Cloud lets you download it; a self-hosted cluster has it as `ca.crt` in its certificates directory). GateRook never sends a client certificate, so sign in with a password. **Test connection** reports the server as CockroachDB with its version, the TLS state and what the user may do. A server that only a bastion host can reach is connected [through an SSH tunnel](ssh-tunnels.md).

For a read-only user:

```sql
CREATE USER gw_reader WITH PASSWORD 'choose-one';
GRANT CONNECT ON DATABASE app TO gw_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO gw_reader;
REVOKE CREATE ON SCHEMA public FROM public;
```

Like PostgreSQL before version 15, CockroachDB lets every user create tables in `public` unless that grant is revoked; Test connection reports such a user as one that can write. Members of CockroachDB's `admin` role count as administrators.

## What works as on PostgreSQL

`sql_list_schemas`, `sql_describe_table`, `sql_list_objects`, `sql_describe_object`, `sql_query`, `sql_explain` and `sql_execute` behave as on PostgreSQL; all but `sql_execute`, which waits for approval, are Read only by default. Every read runs in a `READ ONLY` transaction that is rolled back, with the policy's statement timeout set for that transaction only; CockroachDB refuses a write, a sequence's `nextval` and `SELECT … FOR UPDATE` in it, whatever the user's grants. Before a change is put to a person, CockroachDB's `EXPLAIN` checks that the statement can run and estimates its rows. Results keep CockroachDB's types: `INT8`, `DECIMAL`, `BOOL`, `TIMESTAMPTZ`, `BYTES`, `JSONB`, arrays and `UUID`.

`sql_explain` gives the query it explains the rules of `sql_query`; a write, an `EXPLAIN` of its own and a table off the allowlist are refused. CockroachDB has neither `EXPLAIN (FORMAT JSON)` nor the `BUFFERS` option, so GateRook sends `EXPLAIN`, or with `analyze` `EXPLAIN ANALYZE`, and reads CockroachDB's text plan: its operators, estimated and actual row counts, the table and index of each scan, the full scans, and the times of an analyzed query. `EXPLAIN ANALYZE` runs the query in the same read-only transaction, which refuses what it would write. CockroachDB's index recommendations become notes of the plan. `sql_list_objects` and `sql_describe_object` read views, materialized views, sequences, functions, procedures, triggers and enum and composite types from `pg_catalog` as on PostgreSQL.

The differences GateRook accounts for: CockroachDB names itself in a session parameter rather than in `server_version` (which reads `13.0.0`), has no `EXPLAIN (FORMAT JSON)`, and refuses privilege checks of its virtual `crdb_internal` tables, which listings and Test connection leave out, as they hold cluster internals rather than data. Unlike PostgreSQL, a CockroachDB statement can read another database of the cluster by naming it (`other_db.public.orders`); GateRook refuses a table name whose database isn't the one the call runs in, on PostgreSQL connections of either server, so a connection stays in the databases selected for it.

## Verify

The `cockroach` profile of the [Docker test services](../test-services/README.md#cockroachdb) runs one CockroachDB node with TLS for the connector's integration test. JVM checks do not establish native-image or installer compatibility, nor behaviour against multi-node clusters or CockroachDB Cloud.

Cockroach Labs documents [PostgreSQL compatibility](https://www.cockroachlabs.com/docs/stable/postgresql-compatibility), [authentication](https://www.cockroachlabs.com/docs/stable/authentication), [`EXPLAIN`](https://www.cockroachlabs.com/docs/stable/explain) and [privileges](https://www.cockroachlabs.com/docs/stable/security-reference/authorization).

See [SQL diagnostics and transactional batches](sql-diagnostics.md) for index health and the transaction requirements.
