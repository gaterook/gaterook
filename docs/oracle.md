# Control AI access to Oracle Database

Put Oracle access behind GateRook's MCP Firewall to scope schemas and tools, bound reads, and review database changes before execution by default. Stored connection passwords are encrypted in GateRook, and calls pass through its shared [execution controls and audit protection](security.md). Use database grants and verified TLS alongside these controls.

The built-in **Oracle Database** connector uses JDBC Thin to connect to Oracle Database 19c and later. It exposes the same tools as MySQL: `sql_list_schemas`, `sql_describe_table`, `sql_list_objects`, `sql_describe_object`, `sql_query`, `sql_explain` and `sql_execute`, plus parameterized SQL query templates.

## Connect

Choose **Oracle Database** in **Connections → Add connection**. Enter the listener host and port, the service name and the database user and password; the password is required, because Oracle refuses a sign-in without one. For example, use `oracle.example.test`, port `1521` and service `orders.example.test`. The service name is stored in `connection.database`; one connection reaches one service. SID connections, TNS aliases and Oracle wallets are not supported. The form offers `localhost` for the host when a listener answers on port 1521 of this computer, and once the user signs in, it offers the schemas with tables the user may read for **Default schema** and the schema allowlist.

Under **Advanced**, select the transport that matches the listener. The default, **Verify the CA and host name**, uses TCPS and requires a TLS listener on the chosen port. **Verify the CA** also uses TCPS. Supply a private CA certificate in PEM format when needed; otherwise the driver uses the system trust store. **Off** uses unencrypted TCP.

The default schema is the authenticated user's schema. Set **Default schema** to use another permitted schema. Unquoted Oracle identifiers use uppercase; double-quote case-sensitive names. Restrict accessible schemas with the connection's schema allowlist and the endpoint's SQL policy. When an external credential provider supplies the username, set an explicit default schema or qualify table names for schema introspection.

**Test connection** reads what the user may do from Oracle's dictionary views, without write probes. Session privileges such as `CREATE SESSION` do not count as schema changes, and the grants Oracle gives `PUBLIC` on its own schemas do not count as writes, so a user with only `CREATE SESSION` and `SELECT` grants is reported as read-only.

A listener that only a bastion host can reach is connected [through an SSH tunnel](ssh-tunnels.md). The Oracle driver connects through a SOCKS listener on `127.0.0.1` that takes one connection to the listener's host and port while the driver connects; name a listener that serves the database itself, because a redirect to another host (a RAC SCAN listener's) is refused.

## Bound reads and review database changes

`sql_query` runs one analyzed read in an explicit read-only transaction and rolls it back when finished. Row, response-size and timeout limits apply. Oracle statement timeouts use JDBC cancellation rounded up to whole seconds. `sql_list_schemas` lists accessible tables and views within the allowlist; `sql_describe_table` returns their columns and constraints. SQL query templates bind parameter values through JDBC; boolean parameters use `1` and `0` for compatibility with Oracle 19c.

`sql_execute` requires approval by default and follows the shared SQL policy. Oracle schema changes commit implicitly and cannot be rolled back; the approval preview identifies this behavior. The approval of an Oracle change shows no estimated rows: GateRook plans no change before a person approves it.

Use a restricted database user and trusted schemas and views. The connector blocks explicit unknown function calls, procedural PL/SQL and database links. A read-only transaction does not prevent an Oracle autonomous routine from producing side effects, including when a view or an implicit function reference invokes it. Restrict database grants accordingly.

## Query plans and other objects

`sql_explain` is Read only by default. The query it explains gets the rules of `sql_query`: one analyzed `SELECT` or `WITH … SELECT` with built-in functions only, without PL/SQL, package calls, sequences or database links, and an `EXPLAIN` of its own is refused like any other. GateRook builds the statement itself, `EXPLAIN PLAN SET STATEMENT_ID = '<id>' INTO SYS.PLAN_TABLE$ FOR <query>` with an id of its own, then reads the plan's rows and `DBMS_XPLAN.DISPLAY` of that id. `EXPLAIN PLAN` parses and optimizes the query and never runs it. Because it inserts the plan's rows, a `READ ONLY` transaction refuses it (ORA-01456), so this transaction alone is read-write; it always ends with `ROLLBACK`. The rows go into Oracle's own plan table, a temporary table whose rows only the session sees, named in full so that a table called `PLAN_TABLE` in the current schema can't take them, and none of them stays. The summary gives the operators, the tables accessed in full, the indexes, and Oracle's estimated rows and cost; `analyze` is refused, since nothing runs to measure.

`sql_list_objects` and `sql_describe_object` are Read only by default. They read the dictionary views of what the user may access: views and materialized views (`ALL_VIEWS`, `ALL_MVIEWS`), standalone functions and procedures with their arguments (`ALL_ARGUMENTS`), triggers with their tables (`ALL_TRIGGERS`), sequences (`ALL_SEQUENCES`) and types, in the schemas Oracle doesn't maintain. A routine's, a trigger's or a type's source comes from `ALL_SOURCE`, which shows it to the owner and to users who may execute it; source text is cut to the call's limits, each line to the cell limit and all of it to the response size. The routines of packages are not listed. With a table allowlist, only the schemas it names show objects, a view or materialized view only when the list allows it, and a trigger only when the list allows its table.

## Delivery

Oracle Database is a dialect of the SQL connector and its own unit of delivery: a [connector module](connector-delivery.md#connector-modules) that this release still compiles in ([the bridge](connector-delivery.md#the-bridge-between-two-releases)). The release after downloads it when a connection needs it, about 17 MB, and runs it in a separate Java process. For a person who has an Oracle Database connection, this release installs the module ahead.

## Integration tests

The Docker test suite includes a disposable Oracle service and creates the test user automatically:

```bash
scripts/test-services.sh up oracle
scripts/test-services.sh run mvn -B -ntp -pl connectors/sql -am verify -Pservices \
  -Dit.test=OracleIT -Dfailsafe.failIfNoSpecifiedTests=false
```

The module is tested through an assembled core against the same service. `OracleBridgeCoreProcessIT` checks that this release installs it ahead and goes on serving Oracle itself. `OracleModuleCoreProcessIT` runs the module in a core that doesn't compile Oracle in, which is built with `-Dgateway.withoutBridge`:

```bash
scripts/test-services.sh run mvn -B -ntp -pl app,modules/sql-oracle -am verify -Pservices -Dgateway.withoutBridge \
  -Dit.test=OracleModuleCoreProcessIT -Dfailsafe.failIfNoSpecifiedTests=false
```

`OracleIT` reads the shared `test-services/.env` with `-Pservices` or `GW_TEST_SERVICES`. It also runs when
`GW_ORACLE_HOST` is set explicitly; that selects the external settings below instead of the Compose settings.
See [connector test services](../test-services/README.md) for ports, credentials, profiles and cleanup.

For an external fixture, use a disposable Oracle service and a separate test user with `CREATE SESSION`, `CREATE TABLE` and a small quota on its default tablespace. The tests create and remove `GW_ORACLE_IT_CUSTOMERS`, `GW_ORACLE_IT_ORDERS` and `"GateRook mixed table"` in that user's schema. They use TCP without TLS and must not run against production data. With the Compose service, the suite also creates and removes the `GW_ORACLE_IT_READER` user through `SYSTEM` to check that a reader is reported as read-only; an external fixture skips that test.

From the repository root, with the normal Java toolchain configured:

```bash
export GW_ORACLE_HOST=127.0.0.1
export GW_ORACLE_PORT=1521
export GW_ORACLE_SERVICE=FREEPDB1
export GW_ORACLE_USER=GATEROOK_TEST
export GW_ORACLE_PASSWORD='replace-with-disposable-password'
mvn -B -ntp -pl connectors/sql -am -Dit.test=OracleIT \
  -Dfailsafe.failIfNoSpecifiedTests=false verify
```

The suite exercises real connection checks, queries, approved writes, read-only enforcement, schema metadata, parameter binding, cancellation and query plans. With the Compose service, `SYSTEM` also creates a view, routines, a trigger, a sequence and a type in the test user's schema to list and describe them, and drops them afterwards; an external fixture skips that test. TCPS certificate verification is not covered by this suite.

See [SQL diagnostics and transactional batches](sql-diagnostics.md) for index health and the transaction requirements.
