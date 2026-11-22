# Control AI access to Google BigQuery

GateRook's MCP Firewall lets AI apps explore BigQuery datasets, see what a statement would cost with a free dry run, and run GoogleSQL reads within a cost limit per statement, and holds every change for your review. BigQuery's own dry run decides what a statement is before anything runs. The [security model](security.md) explains execution controls, explicit Bypass, and the append-only, tamper-evident audit trail.

## Connect a project

The built-in **Google BigQuery** connector (`bigquery`) calls BigQuery's REST API v2 at `bigquery.googleapis.com`. There is no BigQuery client library in GateRook; requests go only to Google's APIs, and Google tokens never go anywhere else. Choose:

- the **project** that runs, and pays for, the queries, and optionally the **location** of the jobs (`US`, `EU`, `europe-west1`);
- the **credentials**: your Google sign-in on this computer (Application Default Credentials, from `gcloud auth application-default login`) or a service account key, stored encrypted in GateRook. Either can **impersonate** a service account; outside dev, **Test connection** warns when calls use your own sign-in;
- the **datasets** agents may use: `dataset` in the project, or `project.dataset`, with `*` matching any characters. Empty, every dataset the credentials may read.

While you fill in the form, GateRook fills in the project of a pasted key, or the one gcloud works in on this computer. Once the form can sign in, it signs in as Test connection does and lists the project's datasets with their locations, and the other projects BigQuery shows the credentials.

Give readers `roles/bigquery.dataViewer` on the datasets and `roles/bigquery.jobUser` on the project. BigQuery has no read-only session: the credentials' roles stay part of the boundary, so a reader should not hold `dataEditor`. Test connection lists the datasets agents may use and runs a dry run of `SELECT 1` to check that the credentials can run jobs.

## Bound reads and review exact changes

| Tool | What it does | Cost | Default mode |
| --- | --- | --- | --- |
| `bigquery_list_datasets` | Datasets agents may use in the project | Free: metadata | Read only |
| `bigquery_list_tables` | Tables, views and their kinds in one dataset | Free: metadata | Read only |
| `bigquery_describe_table` | Columns with nested fields, partitioning, clustering, row count, size, and a view's query | Free: metadata | Read only |
| `bigquery_dry_run` | BigQuery's dry run of one statement, a read or a change: its type, the bytes it would process against the limit, the tables and views it reads, a DDL target and a `SELECT`'s columns | Free: nothing runs | Read only |
| `bigquery_query` | One GoogleSQL `SELECT`, with named parameters | The bytes it processes, at most **Data per statement** | Read only |
| `bigquery_execute` | One DML or DDL statement | The bytes it processes, at most **Data per statement** | Approval |

Before a statement runs, BigQuery dry-runs it: free, nothing runs, and BigQuery names the statement type, the tables it reads and the bytes it would process. `bigquery_query` runs only what BigQuery calls a `SELECT`, of tables in the connection's datasets, within **Data per statement** under **Advanced** (10 GiB by default), and runs it with that limit as BigQuery's `maximumBytesBilled`, so BigQuery itself stops a query that would bill more. Tables read through a view count as the tables BigQuery reports. The dry run doesn't name `INFORMATION_SCHEMA` views among them, so while the connection lists datasets GateRook reads those from the statement itself: `dataset.INFORMATION_SCHEMA.…` (or `project.dataset.INFORMATION_SCHEMA.…`) of a dataset on the list runs, and a region's (`region-us.INFORMATION_SCHEMA.…`), a bare one or another dataset's is refused, as it would list what is off the list (every dataset's tables, the project's jobs with their query texts).

Name tables as `dataset.table` or `project.dataset.table`, and pass values as named parameters (`@since`) of a scalar type: `STRING`, `INT64`, `FLOAT64`, `NUMERIC`, `BIGNUMERIC`, `BOOL`, `DATE`, `DATETIME`, `TIME` or `TIMESTAMP`. Answers keep BigQuery's types: an `INT64` is a JSON number only where JavaScript keeps it exact, `NUMERIC` stays text, a `TIMESTAMP` is ISO 8601 in UTC, `BYTES` show their first 256 bytes in hex, records are objects and repeated fields arrays. A large result returns `nextCursor`, which reads the next rows of the same job without running the query again. A query that outlives its call is cancelled.

GateRook first reads each statement by GoogleSQL's tokens: strings with their escapes, triple quotes, raw and bytes prefixes, backtick names, and `#`, `--` and block comments. It refuses what it can't read with certainty (an open quote, a backslash in a raw string or a quoted name), more than one statement, scripting and transactions, `EXPORT DATA`, `LOAD DATA`, `CALL`, `GRANT` and `REVOKE`, row access policies, reservations and project options, and functions that call another service or database from BigQuery (`EXTERNAL_QUERY`, `ML.GENERATE_TEXT`, `AI.GENERATE` and their kin), as the byte limit doesn't cover what those cost or change.

`bigquery_dry_run` answers with that dry run itself: what BigQuery reads the statement as (`SELECT`, `UPDATE`, `CREATE_TABLE_AS_SELECT`, …), the bytes it would process and how exact BigQuery says the estimate is, whether that is within **Data per statement**, the tables it reads (those behind views too), the views, a DDL statement's table, dataset or routine, a `SELECT`'s columns, and the tool that would run it: `bigquery_query`, `bigquery_execute` after approval, or none, over the limit or for a kind of statement GateRook doesn't run. It names at most 100 tables and views and says how many more there are. Nothing runs and nothing is billed, so DML and DDL may be dry-run too, without approval. The estimate is BigQuery's: usually an upper bound, and 0 bytes for a table with row-level security. The statement reader's refusals apply as to the other tools, and so does the dataset list: a change must name its table in a listed dataset, `INFORMATION_SCHEMA` is read as for `bigquery_query`, and a dry run that shows a table, a view or a target in a dataset off the list is refused without naming it, so no name, size or column from outside the connection's datasets is shown. (`bigquery_query` and `bigquery_execute` check the tables a dry run reports and a DDL statement's table or dataset; the dry run tool checks the views it reports too.)

`bigquery_execute` runs one `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE`, `CREATE`, `ALTER`, `DROP` or `UNDROP`. While the connection lists datasets, the statement must name its table as `dataset.table` in one of them. The approval shows the exact statement, its parameters, BigQuery's statement type, the bytes it would process and the tables it reads; a statement BigQuery refuses, a read, or one over the limit is never put to a person. What runs is the approved statement, once, with a request id derived from the approval. A change is never retried: an answer lost after the request was sent reports the outcome as unknown, and the job's id tells you where to look.

## Verify

The connector's tests run against a fake of Google's token server and BigQuery's REST API in every build, which answers with the shapes Google documents (a dry run's `JobStatistics2`); there is no BigQuery emulator. JVM checks do not establish native-image or installer compatibility, nor behaviour against BigQuery itself.

Google documents [jobs.query](https://cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query), [dry runs](https://cloud.google.com/bigquery/docs/running-queries#dry-run), [maximum bytes billed](https://cloud.google.com/bigquery/docs/best-practices-costs#limit_query_costs_by_restricting_the_number_of_bytes_billed), [query parameters](https://cloud.google.com/bigquery/docs/parameterized-queries) and [BigQuery roles](https://cloud.google.com/bigquery/docs/access-control).
