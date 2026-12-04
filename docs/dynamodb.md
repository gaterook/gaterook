# Control AI access to Amazon DynamoDB

GateRook's MCP Firewall lets AI apps read DynamoDB tables with bounded queries and holds every change for your review. With an IAM role, AWS itself limits each call to what it needs. The [security model](security.md) explains execution controls, explicit Bypass, and the append-only, tamper-evident audit trail.

## Connect with a role

The built-in **Amazon DynamoDB** connector (`dynamodb`) calls DynamoDB's JSON API in one region, signed with SigV4. There is no DynamoDB SDK in GateRook; requests go only to `dynamodb.<region>.amazonaws.com` (`.amazonaws.com.cn` in China), or on a dev connection to the [local endpoint](#develop-against-dynamodb-local-or-localstack) you set. Choose the region and the credentials:

- an **access key** (stored encrypted in GateRook), or an **AWS profile** of this computer (`~/.aws/config` and `~/.aws/credentials`). A profile may not use SSO, `credential_source`, `web_identity_token_file` or a `role_arn` of its own; a `credential_process` runs with a warning, though never for the form's suggestions;
- optionally a **role to assume**, with an external ID in its trust policy.

With a role, **Session policy** defaults to each call's own permissions, which AWS enforces whatever the role itself may do:

| Call | Session policy |
| --- | --- |
| Every read | `DescribeTable`, `DescribeTimeToLive`, `Query`, `Scan`, `GetItem`, `BatchGetItem` and `PartiQLSelect` on the connection's tables, and `ListTables` |
| An approved `dynamodb_execute` | `PartiQLInsert`, `PartiQLUpdate`, `PartiQLDelete` and `PartiQLSelect` on its one table |
| An approved `dynamodb_batch_write` in batch mode | `dynamodb:BatchWriteItem` on its one table |
| An approved `dynamodb_batch_write` in transaction mode | `dynamodb:PutItem` if it puts and `dynamodb:DeleteItem` if it deletes, on its one table |

IAM has no `TransactWriteItems` action: AWS authorizes each action of a transaction as the item operation it is, a condition included. GateRook sends no `ConditionCheck` or `Update` action, so a transaction's session allows neither `ConditionCheckItem` nor `UpdateItem`. On prod the session policy can't be turned off. Without a role, each call has every permission of the key or profile: **Test connection** says so, as a warning outside dev.

**Tables** lists the tables agents may use (`*` matches any characters, as in `orders-*`). Empty, every table the credentials may read. Test connection reports the identity AWS sees (`sts:GetCallerIdentity`) and the tables agents may use.

While you fill in the form, GateRook suggests the profiles of `~/.aws/config` and fills in the profile's region. Once the form can sign in, with the same credentials and read session as Test connection, it lists the region's tables under **Tables**.

## Develop against DynamoDB Local or LocalStack

On a dev connection, **Advanced › Local endpoint** sends every request to DynamoDB Local or LocalStack on this computer instead of AWS, such as `http://localhost:8000` (DynamoDB Local) or `http://localhost:4566` (LocalStack). It takes only `localhost`, `127.0.0.1` or `[::1]` with a port, over `http` or `https`, and nothing else in the URL. GateRook refuses it on stage and prod connections, and refuses a connection that has both a local endpoint and a role, since assuming the role would ask AWS STS. Before each request to `localhost`, GateRook checks that every address of that name is this computer's.

Requests stay signed with SigV4 for the connection's region, with the connection's access key or profile. DynamoDB Local and LocalStack take any key, so use a test key here, not a key of AWS. The form still checks the key ID's format (`AKIA` and 16 capital letters or digits), so a local default such as LocalStack's `test` doesn't fit: use AWS's documented example ID `AKIAIOSFODNN7EXAMPLE` with any secret. With a local endpoint, **Test connection** and the form's suggestions ask neither STS nor AWS: they report the local endpoint, with no AWS identity, and list the tables the endpoint has. Approvals name the endpoint in place of the region.

Only you set the local endpoint (it is marked `x-person-only`): which program listens on a loopback port is a fact of this computer, and that program gets requests signed with your credentials. An AI connection import can't propose it, and an endpoint share or a teammate's copy leaves it out; the imported connection is created off, with **Setup required**, until you set it again on that computer.

## Bound reads and review exact changes

| Tool | What it does | Default mode |
| --- | --- | --- |
| `dynamodb_list_tables` | Names of the tables agents may use | Read only |
| `dynamodb_describe_table` | Key schema, secondary indexes, item count, size, billing mode, stream, TTL | Read only |
| `dynamodb_stream_records` | List shards or page through one shard of an allowed table's currently enabled stream | Read only |
| `dynamodb_create_table` | Create an on-demand dev test table with one partition key | Approval |
| `dynamodb_delete_table` | Delete an explicitly designated dev test table and its contents | Approval |
| `dynamodb_update_ttl` | Enable or disable expiration using the approved timestamp attribute | Approval |
| `dynamodb_query` | Items of one partition key, with key condition, filter, projection, a table or an index | Read only |
| `dynamodb_scan` | Items of a whole table or index with an optional filter | Read only; Approval on prod |
| `dynamodb_partiql` | One PartiQL `SELECT` with `?` parameters | Read only |
| `dynamodb_execute` | One PartiQL `INSERT`, `UPDATE` or `DELETE` | Approval |
| `dynamodb_batch_write` | Puts and deletes of one table: up to 25 in one `BatchWriteItem`, or up to 100 in one `TransactWriteItems` | Approval |

Expressions are DynamoDB's own (`KeyConditionExpression`, `FilterExpression`, `ProjectionExpression`), with placeholders in `names` (`{"#s": "status"}`) and typed values in `values` (`{":id": {"S": "c-42"}}`). PartiQL parameters are typed values too. GateRook refuses a value that isn't one typed value of a known type.

Answers show items as plain JSON: a number is a JSON number only where JavaScript keeps it exact, otherwise its text; binary values show their first 256 bytes in hex with their length; long strings are cut to the endpoint's cell size. Each answer reports the read capacity it used. DynamoDB's `Limit` counts the items it reads before a filter, so a call reads up to five pages to fill its limit, and returns `nextCursor` where DynamoDB stopped. Cursors are sealed by GateRook and belong to one connection and one request.

GateRook reads each PartiQL statement by its own tokens before it runs. A statement with a comment, a semicolon, a control character or an open quote is refused rather than guessed at, and so is one with a second `FROM` (or `INTO`): a statement has one table, and which of two names it is not GateRook's to guess. `dynamodb_partiql` runs only a `SELECT`; `dynamodb_execute` runs only `INSERT`, `UPDATE` or `DELETE`, which DynamoDB applies to one item named by its full primary key. The table must be on the connection's list. The approval shows the exact statement, its parameters and its table, and what runs is the approved statement, not the call's arguments. A change is never retried: a connection lost after the request was sent reports the outcome as unknown.

`dynamodb_scan` reads, and pays for, every item of the table up to its limit; prefer `dynamodb_query` when you know the key. A PartiQL `SELECT` without a key condition scans the table as well.

### Batch writes

`dynamodb_batch_write` writes items of one table of the connection's list in one request. Each entry of `operations` is `{"put": item}`, the whole item in typed values (it creates the item, or replaces the one with its key), or `{"delete": key}`, the item's full primary key:

- `mode: batch`, the default, sends one `BatchWriteItem` of 1 to 25 entries. Each put and delete is atomic on its own, the request as a whole is not: DynamoDB may return some entries as `UnprocessedItems`. The answer lists them as not written, by entry, and GateRook never sends them again; propose them in a new call if they are still needed. `BatchWriteItem` takes no conditions.
- `mode: transaction` sends one `TransactWriteItems` of 1 to 100 entries, all or nothing. An entry may carry a `condition` (a `ConditionExpression` such as `attribute_not_exists(id)`) with its own `names` and `values`. When DynamoDB cancels the transaction, nothing is written, and the answer names each reason DynamoDB gives with its entry, such as `ConditionalCheckFailed`.

Values are typed values, checked as `dynamodb_execute`'s parameters are, and an item may appear once in a request. Without any request, GateRook compares the keys of deletes and refuses an item given twice; before the approval exists, it reads the table's key schema (`DescribeTable`, under the read session) and refuses an entry without its full key, a key of the wrong type, or a key that appears twice. Credentials that may not describe the table still get the approval, with a warning, and DynamoDB itself refuses a request that names an item twice. The request is bounded by the endpoint's request size and by DynamoDB's own limits: 16 MB for a batch, 4 MB for a transaction.

The approval shows the exact request JSON, the mode, the number of puts, deletes and conditions, the key schema it was checked against and the session it runs in. What runs is the approved request, read back and checked again, never the call's arguments. A batch write is never retried: a connection lost after the request was sent, or a server error, reports the outcome as unknown.

## Verify with moto

For local verification, start the opt-in [moto service](../test-services/README.md) with `scripts/test-services.sh up dynamodb` and run the connector's integration test with `-Pservices`. It covers batch writes and transactions, a cancelled transaction, and a connection whose local endpoint is moto while STS points at a closed port. moto emulates DynamoDB and STS but enforces no IAM policy and never leaves items unprocessed: the session policies' contents and unprocessed entries are checked against a fake of the API. JVM checks and emulator tests do not establish native-image or installer compatibility, nor behaviour against AWS itself, DynamoDB Local or LocalStack.

AWS documents the [DynamoDB API](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/Welcome.html), [BatchWriteItem](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_BatchWriteItem.html), [TransactWriteItems](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html), [PartiQL for DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/ql-reference.html), [IAM actions for PartiQL](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/ql-iam.html), [IAM with DynamoDB transactions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html), [actions, resources and condition keys for DynamoDB](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazondynamodb.html) and [session policies](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies.html#policies_session).


Under **Advanced → Test tables**, the connection owner can enter exact disposable table names. A dev connection
can create or delete those names only when its ordinary Tables filter also permits them. Deletion requires
`DescribeTable` to confirm the physical table identity at approval and execution. It respects deletion protection.
TTL changes also recheck table identity. Enabling TTL lets DynamoDB delete expired items asynchronously.

Stream records use `DescribeTable`, under the same read session policy as every other read (so a table name the agent invents never costs a new session), to locate the current stream. Omit `shard` to list its shards, then pass one
shard to read from its oldest retained event. Pass `nextCursor` with the same table and shard to continue.
An empty page can have a continuation. AWS shard iterators expire after 15 minutes. The role needs
`DescribeStream`, `GetShardIterator` and `GetRecords` on that stream. Each generated session policy grants
only the corresponding action on the exact resource.
