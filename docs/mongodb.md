# MongoDB

The MongoDB connector (`mongodb`) reads documents with `mongo_find`, `mongo_aggregate`, `mongo_count` and `mongo_explain`, reports collection and database storage, and provides ten change tools that start in **Approval** on every environment. Review the exact command, database and collection before approving. Creating or renaming a collection always requires human approval. Other change tools support an explicitly configured **Bypass** mode. No tool takes an arbitrary command, runs server-side JavaScript or drops a database. The [security model](security.md) explains execution controls and the audit trail.

## Connect

Connect with **Host and port**, or with a **Connection string** (`mongodb://` or `mongodb+srv://`) without a user name or password: those go into **Credentials**, with the **Auth database** (`admin` by default) and, under **Advanced**, the **Mechanism**. The connection string can't set what the form decides, such as the TLS checks, the mechanism or a time limit. **Connection type** **Auto**, the default for new dev and stage connections, uses TLS when the server speaks it and checks that before signing in; new prod connections use **TLS**. A private CA goes into **CA certificate**.

**Read preference** is `secondaryPreferred` on prod and `primary` elsewhere; changes always run on the primary. **Databases** lists the databases agents may use: with several, each call names one. **Collections the agent may read** (`orders.*`, `orders.orders`) narrows them further. Empty, agents may use every database the user can read except `admin`, `local`, `config` and `system.*` collections; a system database needs an entry naming it, a `system.*` collection an entry naming that very collection. The list applies to every tool, changes included, and to the collections a `$lookup`, `$graphLookup` or `$unionWith` reads. An entry opens a `system.*` collection to reads only: no change tool writes one, whatever the list says, because they are the server's own (`system.js` holds stored JavaScript, `system.views` defines views).

**Test connection** shows the server's version and what the user may really do (`connectionStatus` with its privileges), and warns when the user can write. While you fill in the form, GateRook offers `localhost` when a server answers on port 27017 and, once the form can sign in, lists the databases the user may read. A server that only a bastion host can reach is connected [through an SSH tunnel](ssh-tunnels.md); MongoDB Atlas, Amazon DocumentDB and the other [compatible services](compatible-services.md#mongodb-protocol) use this connector too.

The user's roles are the boundary on the server. Give agents a user with the `read` role, and the write privileges only on what they should change: `insert`, `update`, `remove`, `createIndex`, `dropIndex` `dropCollection`, `createCollection` and `renameCollectionSameDB` for the corresponding change tools. A rename also needs permission to list the source collection with its UUID.

## Tools

| Tool | What it does | Default mode | Destructive |
| --- | --- | --- | --- |
| `mongo_find` | Documents matching a filter, with projection, sort, skip and limit | Read only | no |
| `mongo_aggregate` | An aggregation pipeline of read stages; `$out` and `$merge` are refused | Read only | no |
| `mongo_count` | The number of documents matching a filter, or with `estimate` the collection's metadata count | Read only | no |
| `mongo_explain` | MongoDB's plan for a find or an aggregation; `executionStats` also runs it | Read only | no |
| `mongo_collection_stats` | Document count, storage bytes and index bytes for one collection | Read only | no |
| `mongo_database_stats` | Totals for visible, permitted user collections in a database, up to 100 collections and the call’s row limit. `truncated` indicates partial totals | Read only | no |
| `mongo_create_collection` | Create an ordinary collection with an optional declarative validator, or a time-series collection | Approval | no |
| `mongo_rename_collection` | Rename a permitted ordinary collection within the same database to a permitted, unused name | Approval | yes |
| `mongo_insert` | 1 to 1,000 documents in one ordered insert | Approval | no |
| `mongo_update` | The first document matching a filter, with update operators or an update pipeline | Approval | yes |
| `mongo_update_many` | Every document matching a filter | Approval | yes |
| `mongo_delete` | The first document matching a filter | Approval | yes |
| `mongo_delete_many` | Every document matching a filter; `{}` deletes them all | Approval | yes |
| `mongo_create_index` | An index of 1 to 32 keys (`1`, `-1`, `"text"`, `"hashed"`, `"2dsphere"`), optionally named, `unique`, `sparse`, with `expireAfterSeconds` or a `partialFilterExpression` | Approval | yes |
| `mongo_drop_index` | One index by name; never `_id_` or `*` | Approval | yes |
| `mongo_drop_collection` | A collection with all its documents and indexes | Approval | yes |

**Destructive** is what the tool tells MCP clients (`destructiveHint`): it can remove or overwrite data. An index counts too, because a TTL index (`expireAfterSeconds`) makes MongoDB delete documents by itself; its approval says how many are already past it.

Filters, documents, pipelines and keys are Extended JSON, canonical or relaxed; a string may use mongosh literals such as `ObjectId('…')` and `ISODate('…')`. Answers are relaxed Extended JSON, with `$numberLong` for integers outside ±2^53. `describe_connection` lists the databases and collections agents may use and, for one collection, its indexes and the types of its fields.

GateRook checks every argument before anything is sent: `$where`, `$function`, `$accumulator` and MongoDB's internal `$_` operators are refused at any depth, `$out` and `$merge` wherever they appear, and a stage that isn't on the list of read stages. `mongo_explain` gets exactly the checks of the `mongo_find` or `mongo_aggregate` call it explains, and the filters of counts, deletes and partial indexes those of a find's filter. Inserted documents are data: a field named `$where` in one is stored, not run. No change tool touches a `system.*` collection.

`mongo_explain` with `verbosity` `queryPlanner`, the default, plans the query and runs nothing; `executionStats` runs it within the time limit. Its answer summarizes the winning plan's stages, the indexes it uses, whether it scans the whole collection and, with `executionStats`, what it returned and examined; the server's own explain document follows, without its `serverInfo`, when it fits the response size limit.

A collection validator accepts `$jsonSchema` with `bsonType`, `required`, `properties`, `items` and boolean `additionalProperties`. For a time-series collection, specify `timeSeries.timeField` and optionally `metaField` and `granularity` (seconds, minutes or hours). A rename binds the approval to the source collection UUID. The server checks the UUID and refuses to overwrite an existing destination. Compatible services must implement these server-side checks to accept a rename.

## Limits

- Reads return at most the call's document limit (1,000 on dev and stage, 100 on prod by default), within the response size limit (512 KB, prod 256 KB) and with long values cut to the cell size. They read one document more to tell that more match, and never spill to disk.
- Every call runs within the environment's statement time limit (5 s, prod 3 s), or the connection's own **Query time limit** when that is stricter; it is the server's `maxTimeMS`. An explained query runs as `mongo_find` or `mongo_aggregate` would, with the same document limit.
- A change has the same time limit for the whole operation, from choosing the server to its answer. MongoDB stops an index build that runs longer; build large indexes with your own tools.
- An insert carries at most 1,000 documents and the endpoint's request size, measured on the documents' BSON (256 KB, prod 64 KB by default). A larger insert is refused whole; GateRook never sends part of it. The read document limit doesn't cap inserts, updates or deletes.

## Approvals

The approval shows the command as it is sent, the database, the collection and the primary it runs on. The driver adds the call's id as `comment`, which administrators see in `currentOp` and the profiler, and may send a lower `maxTimeMS` when less time is left. Writes use the server's default write concern and are acknowledged. A document without `_id` gets a new ObjectId as it is sent; the approval says how many do. Every change also takes an optional `note`: why the agent needs it, shown to the approver as unverified and never sent to MongoDB.

Before it asks you, GateRook reads what the change would touch now, on the primary and within about two seconds: how many documents a delete matches (up to 100,000; estimated from the collection's metadata for `{}`), how many documents and which indexes a collection to drop or index has, how many documents a TTL index would expire at once, and the definition of an index to drop. A read that fails or runs out of time leaves its line out. Dropping a collection or an index that isn't there is refused without a request. Warnings name what can't be taken back: `{}` deletes every document of the collection, an index build costs time and server resources, a TTL index deletes documents on its own, and a dropped collection loses its documents and indexes.

What runs is the approved request, not the call's arguments, checked again before it is sent. A change is never retried. A duplicate key or a failed validation stops an insert at that document: the answer is an error that says how many documents went in, their ids, and the server's message. A change whose connection is lost after it was sent, whose server stops being the primary, that the server can't confirm with its replicas, or an update or delete of several documents that stops part-way has an **unknown outcome**: GateRook doesn't run it again, so read the data before deciding to retry. `mongo_create_index` answers whether it built the index or the index already existed.

## Verify

The module's unit tests need no server. Its integration tests start a real `mongod` with access control (8.0.23 from flapdoodle's cache, or `GW_MONGOD_BIN`) and run every tool against it: `mvn -B -ntp -pl connectors/mongodb -am verify`. `-Pmongo-it` adds MongoDB 7.0 and 9.0, from Linux release tarballs, for Test connection, `mongo_find` and `mongo_aggregate`. Lost connections and write concern errors are produced with the server's test fail points, and the summaries of slot-based and sharded explain answers are checked on recorded shapes. A replica set, a sharded cluster, Atlas, the compatible services and the native image were not part of these tests.

After installing a build with new tools, restart GateRook and refresh or reconnect the AI client's MCP session if it still shows the previous tool list.
