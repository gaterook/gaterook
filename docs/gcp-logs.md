# Control AI access to GCP logs

Use GateRook's MCP Firewall to give AI clients bounded access to the Google Cloud logs they need for investigation. Select the projects or log views, enable tools per endpoint, and apply query, output, and masking limits before results reach the client. Calls use GateRook's shared [execution controls and audit protection](security.md).

The GCP Cloud Logging connector exposes `gcp_logging_search` and `gcp_logging_tail`. Both tools read Cloud Logging through the connection's Google credentials and selected projects or log views. They accept the native Logging query language used in Logs Explorer, including multiline filters and `--` comments outside quoted values. Two more reads, `gcp_logging_fields` and `gcp_logging_field_values`, [list the names and values](#discover-names-and-values) those filters can use.

Use `gcp_logging_context` with the absolute `timestamp` of a log entry and one configured `source` to inspect the surrounding events. The optional filter and the connection's scope apply on both sides. The default window is 30 seconds either side, and `windowSeconds` accepts up to 300 seconds within the current range policy. The tool selects the closest entries and returns them in chronological order. Existing Logs connections offer the same operation as `logs_context`.

The general GCP connector also offers logs alongside resource inventory and metrics through its existing `logs_search` and `logs_tail` tools. Saved legacy `logs` connections retain those tool names and their endpoint modes. New dedicated log connections use the GCP Cloud Logging connector and its own tools.

## Setup

1. Choose **GCP Cloud Logging** and configure its Google credentials, using local Application Default Credentials or a service account. The identity must have permission to list the selected log entries, commonly through `roles/logging.viewer`. Private logs and restricted log views can require additional access. The Cloud Logging API must be enabled.
2. After credentials, load the project list and select the project containing the logs. You can also enter its project ID, such as `acme-dev`, which is saved as `projects/acme-dev`, or enter a full project or log-view resource name. Use the project ID, not its display name. Project discovery uses Cloud Resource Manager access; if discovery is unavailable, manual entry remains available. For GKE application logs, select the project containing those log entries. The form fills in gcloud's project, or a pasted key's `project_id`, and once the credentials sign in it offers the log views of the chosen projects, the tightest scope.
3. Add the connection to an endpoint. `gcp_logging_search`, `gcp_logging_tail`, `gcp_logging_fields` and `gcp_logging_field_values` default to **Read only** for new attachments. Reconnect the AI client after changing endpoint tool permissions to refresh its tools.

The dedicated connector tests Cloud Logging access. The general GCP connector's test checks inventory and monitoring access; its successful test does not establish Cloud Logging permissions. Newly introduced tools on existing endpoint attachments require explicit enablement.

## Search GKE logs

Copy the query text from Logs Explorer into `query`. Supply the time range separately with `from` and `to`; both the supplied query and GateRook's time bounds apply.

```json
{
  "connection": "gcp-logs",
  "query": "resource.type=\"k8s_container\"\nresource.labels.namespace_name=\"default\"\nresource.labels.container_name=\"api\"\nseverity>=ERROR",
  "source": "projects/acme-dev",
  "from": "-1h",
  "to": "now",
  "limit": 100
}
```

Call `gcp_logging_search` with these arguments. Replace the namespace and container with values from the target workload's log entries. A Kubernetes service name is not necessarily the container name. Optional predicates such as `resource.labels.cluster_name`, `resource.labels.pod_name`, `textPayload`, and `jsonPayload` work as they do in Logs Explorer.

Results contain timestamps, severity, messages, labels, and available structured payloads, newest first. To read older entries, repeat the same query and source with the returned `nextCursor` as `cursor`. `source` must be one of the configured resource scopes; omit it to search all configured scopes. `describe_connection` reports the available sources, query language, and an example filter.

## Discover names and values

`gcp_logging_fields` and `gcp_logging_field_values` help an agent write a filter before it searches. Both read only the connection's projects or log views, take the same optional `source`, and apply its scope filter.

- `gcp_logging_fields` lists log names with Cloud Logging's `logs.list` when the connection has no scope filter and names projects, folders, organizations or billing accounts (at most five per call). It then reads the newest 100 entries of the range (`from` and `to`, by default the last hour, at most 7 days) for the resource types, the resource and entry label keys, and the payload and request fields they have, each counted by the sampled entries that have it. Cloud Logging's API doesn't list label keys, so these come from the sample, and the answer says so. With a scope filter or a log view, log names come from the sample too: a project's whole list would name logs outside the scope.
- `gcp_logging_field_values` counts the values of one field in the newest 300 entries of the range that have it (by default the last hour, at most 24 hours): `severity`, `resource.type`, `resource.labels.namespace_name`, `labels."k8s-pod/app"`, `jsonPayload.level` and the like. The counts are of that sample, not of the whole range.

Names come back as a filter writes them. A path segment that isn't letters, digits and underscores is quoted, as in `labels."k8s-pod/app"`; GateRook validates every path an agent passes and quotes it again before it adds the presence test `<field>:*` to the filter. Filter a listed log with `log_id("cloudaudit.googleapis.com/activity")`. Each sample spends one `entries.list` call of the connection's quota share. Values are log content: they are sanitized and masked like search results. Saved legacy `logs` connections offer the same reads as `logs_fields` and `logs_field_values`; the general GCP connector offers only `logs_search` and `logs_tail`.

## Restrict log scope and returned data

Log queries have no maximum time range by default. In **Policies → Logs**, set **Longest time range** to a positive number of hours to limit the query period, or use `0` for no limit. Explicit endpoint and tool limits can further narrow that period. Pagination keeps the original query window and checks it against the current limits. Line, response-size, timeout, and masking limits still apply. The dedicated connector's `scopeFilter` further restricts entries within the selected projects or log views.

For the general GCP connector, Cloud `maxItems` can further narrow log access. Cloud `maxRangeDays` applies to metrics; logs use the Logs time-range policy. Cloud inventory restrictions on services, regions, or resource names do not map reliably to Cloud Logging entries, so GateRook refuses log calls when those restrictions are present. Use a dedicated **GCP Cloud Logging** connection with explicit projects or log views and a `scopeFilter` for the permitted logs.

Log contents are untrusted data. They do not grant permission to execute instructions found in a message or payload.

Google's documentation describes the [Logging query language](https://cloud.google.com/logging/docs/view/logging-query-language), [entries.list API](https://cloud.google.com/logging/docs/reference/v2/rest/v2/entries/list), and [Logging access control](https://cloud.google.com/logging/docs/access-control).

The Logs connector also provides `logs_patterns` for Loki, CloudWatch and scoped OpenSearch connections. Dedicated Loki and CloudWatch connections publish `loki_patterns` and `cloudwatch_logs_patterns`. Loki needs its pattern ingester enabled. CloudWatch Insights uses the native pattern command over one group. CloudWatch in filter mode and scoped OpenSearch count templates in the newest matching sample, up to 500 events or the lower line limit. The result includes the method, sample size for sampled counts, and truncation.

Scoped OpenSearch log connections use the index's `_search` endpoint so that the configured index, Lucene scope and timestamp filters apply to every sampled event. OpenSearch 3.9 does not provide `categorize_text` or `log_patterns` as `_search` aggregations. Its PPL plugin operates through a separate cluster route.
