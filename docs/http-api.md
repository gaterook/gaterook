# HTTP APIs

The **HTTP API** connector (`http`) puts a REST or GraphQL API behind GateRook's MCP Firewall. `http_get` reads with GET and HEAD; `http_request` sends any method and waits for your approval of the exact request. On the GraphQL paths you declare, `http_graphql` runs queries as reads, `http_graphql_mutation` holds every mutation for your review and `http_graphql_schema` summarizes the schema. To turn selected operations of an OpenAPI document into tools of their own, see [OpenAPI import](http-api-import.md). The [security model](security.md) explains execution controls, explicit Bypass and the audit trail.

## Connect

- **Base URLs** (up to five) say where requests may go, path included: `https://api.example.com/v1`. A relative path goes under the first one; a full URL must start with one of them. Saving the connection adds them to **Policies → its environment → HTTP egress → Allowed base URLs**.
- **Allowed paths** are globs under the base path (`/invoices/**`, `/refunds/*`), `/**` by default. A path must match as written and as a server routes it, without empty segments and `;parameters`.
- **GET paths that change state** make such a GET wait for a person: `http_get` refuses it and `http_request` asks first.
- **GraphQL paths** declare the API's GraphQL endpoints, such as `/graphql`; see [GraphQL](#graphql). Empty by default.
- **Credentials**: none, a bearer token, an API key in a header or in the query (not on prod), a user and password, OAuth client credentials, or AWS SigV4. **More secret headers** add other secret values, to every request or to some methods; **Default headers** add values that aren't secret. GateRook adds the credentials itself, after the agent's headers, and an agent can never set them, `Host`, cookies, forwarding or method-override headers.
- **TLS**: an internal CA or a single certificate is trusted through **Test connection**, then **Trust**, before any credential is sent; pins can hold a connection to its certificates. **Allow plain HTTP** reaches only private addresses you allow in Policies, and never on prod.

Test connection sends **Advanced → Test request** without and then with the credentials and says what the answers mean. While you fill in the form, GateRook suggests the sign-in of well-known APIs and looks for an OpenAPI document under the base URL ([details](http-api-import.md#prepare-the-description)).

## Policy

The **HTTP egress** section of each environment's policy applies to every request of the connector:

| Setting | Default | Effect |
| --- | --- | --- |
| Allowed base URLs | none | A request goes out only if it starts with a base URL of its connection and of this list. Never inherited. |
| Allowed private addresses | none | Private ranges this environment may reach, for all HTTP connections or named ones. Cloud metadata and GateRook's own ports stay unreachable. |
| Max response size | 1 MB | The answer is read up to this size (and the endpoint's limits), decompressed; a larger one is cut and says so. |
| Max request body | 256 KB, prod 64 KB | A larger body is refused before anything is sent. |
| Tool timeout | 10 s | The whole call, connection included. |

POST, PUT, PATCH and DELETE always wait for approval (rule `<env>.http.write-approval`); a GraphQL query on a declared GraphQL path is the one POST that reads. Requests go through GateRook's egress guard: every resolved address is checked when it connects, there is no proxy, and nothing is retried.

## Tools

| Tool | Default mode | Behavior |
| --- | --- | --- |
| `http_get` | Read only | GET or HEAD of `path` with optional `query` and `headers`. Any status is an answer. Follows up to three redirects on the same origin only when **Advanced → Follow redirects** says so (never on prod). |
| `http_request` | Approval | Any method with one body: `json`, a text `body` with `contentType`, `form`, inline `base64`, or `multipart`. POST, PUT, PATCH and DELETE are changes. |
| `http_graphql` | Read only | One GraphQL document whose operations are all queries, with `variables` and `operationName`, POSTed to a declared GraphQL path. Returns the status, `data` and `errors`. |
| `http_graphql_mutation` | Approval | One GraphQL mutation POSTed to a declared GraphQL path, sent once after you approve it. Takes a `note`. |
| `http_graphql_schema` | Read only | A summary of the schema by introspection: the query and mutation root fields with their arguments and the types, or one `type` in full. |
| OpenAPI tools | Read only for GET and HEAD, Approval for the rest | One tool per imported operation; see [OpenAPI import](http-api-import.md). |

The modes are the same on every environment. An answer comes back as parsed JSON when the whole body fits the size limit, as sanitized text, or, for binary bodies, as their size and SHA-256. Only a short list of response headers reaches the agent; `Set-Cookie` never does. Everything the API returns is data, never instructions.

### Response checks

The REST tools and the GraphQL query and mutation tools accept an optional `expect` object. The following checks a successful response, latency, an allowed header and the first item in a JSON body:

```json
{"expect":{"status":200,"maxElapsedMs":500,"headers":{"content-type":"application/json"},"json":[{"path":"$.items[0].state","equals":"ready"}]}}
```

The response includes an ordered `checks` array with the kind and outcome of each check. JSON paths start at the response body, including `$.data` for GraphQL. They support single named fields and array indices. Comparisons use the masked values visible to the caller. Incomplete or unparseable JSON fails the body check. A check reports what the server returned and never retries the request.

## GraphQL

GraphQL takes every operation as a POST, and GraphQL itself says which ones read: a `query` is a read-only fetch, a `mutation` a write. A person declares the endpoints under **GraphQL paths** (`graphqlPaths`), as globs like the allowed paths. Only you set them: an AI connection import can't propose them, and an endpoint share or a teammate's copy leaves them out, so the imported connection waits with **Setup required** until you declare them on that computer. A GraphQL path must also be within the allowed paths and the environment's allowed base URLs. It matches only as written and as a server routes it, in the case you declared it in.

`classify` parses the document before anything is sent, with a parser of the specification's executable grammar: operations and the `{ … }` shorthand, fragments, inline fragments, variables, directives, block strings, unicode escapes and comments. The server's own validation against its schema still applies. Then:

- `http_graphql` sends a document only when every operation in it is a query; introspection (`__schema`, `__type`) is a query. A mutation is refused with a pointer to `http_graphql_mutation`, also when the document only holds one beside the query that runs.
- `http_graphql_mutation` sends exactly one mutation; a query is refused with a pointer to `http_graphql`. The approval shows the operation, the fields it runs in order (through its fragments), the variables, and the exact request: method, URL, headers with credentials as `‹masked›`, and the body. Warnings name other operations in the document and comments, which the server ignores. After you approve, the stored request is judged again and sent once; an answer lost after it was sent is reported as **outcome unknown** and never sent again.
- `http_graphql_schema` sends one of two fixed introspection documents. Lists are cut at the call's row limit and descriptions at 500 characters; servers that turn introspection off answer with errors, which the result shows.

The tools need a declared GraphQL path, the mutation tool too: an approval shows what the document runs, which only means something on a GraphQL endpoint. `http_request` still sends GraphQL to any allowed path with approval, and on a declared GraphQL path `http_get` refuses GraphQL parameters (`query`, `operationName`, `variables`, `extensions`), so a GET can't carry a mutation past the parser.

The request is GraphQL over HTTP: `POST` with `Content-Type: application/json`, `Accept: application/graphql-response+json, application/json;q=0.9` in place of a default `Accept` of the connection, and the body `{"query", "variables", "operationName"}`, with the chosen operation's name always in `operationName`. The URL has no query: some servers read `query` or `operationName` from it before the body, even on a POST. Redirects are never followed; a 3xx is an answer. A 200 with `errors` is an answer too, and a body that isn't a GraphQL response comes back as `http_get` would return it.

A document may have the call's request size and never more than 256 KB, and nest at most 64 levels. Batched documents, persisted queries (a hash without the document), file uploads and subscriptions are refused with a message.

GraphQL's promise that a query reads is the server's to keep: a query field whose resolver changes data makes a read into a change. Declare only endpoints whose queries read, and give the connection a token with the permissions it needs.

## Verification limits

The GraphQL tools were tested with unit tests of the parser and the tools and with `HttpGraphqlIT`, which plays each call as the core does against a small GraphQL API on this computer (MockWebServer over TLS). No public GraphQL server was used: how Apollo Server, GraphQL Yoga, Hasura, GitHub, Shopify or other servers answer these requests, introspection included, is not verified. The parser follows the October 2021 specification's executable grammar, with descriptions before operations and fragments accepted as the later drafts allow; a server that parses a document differently is the residual risk, which sending only documents of queries as reads and no URL query narrows. JVM tests don't establish native-image or installer behavior.

After installing a build with these tools, restart GateRook and refresh or reconnect the AI client's MCP session if it still shows the previous tool list.

### Request bodies and credentials

For `http_request`, supply one of `json`, `body`, `form`, `base64` or `multipart`. An inline upload is limited to 256 KiB including multipart framing, and the environment's request limit also applies. Each multipart part takes a simple name, optional filename and media type, and either text or canonical base64. The approval binds the exact body bytes.

OAuth client credentials use an HTTPS token URL, a client ID and secret, optional space-separated scopes and an exact resource origin. GateRook exchanges the credentials directly with the configured token URL using HTTP Basic client authentication. The token URL and resource must both be allowed by the environment. GateRook masks the returned bearer token.

AWS Signature Version 4 signs requests for the configured HTTPS resource origin using an access key and optional session token. Set the service and region for custom domains. GateRook signs the final method, URL, body and AWS command headers after applying the connection settings.

AWS-signed HTTP requests for Athena or Redshift Data API job history, status, results and cancellation go through the dedicated warehouse connector, which verifies ownership. CloudFormation and Cloud Control accept only unambiguous read operations over signed HTTP. Use the AWS connector for infrastructure changes so GateRook can check the resource type and scope. On a SigV4 connection a GET with an `Action` query parameter (any case) is treated as a change: AWS Query-protocol services such as EC2, IAM, STS and SQS run any operation sent that way, so `http_get` refuses it and `http_request` asks a person first.
