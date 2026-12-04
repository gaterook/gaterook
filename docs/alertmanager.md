# Control AI access to Alertmanager

GateRook's MCP Firewall lets AI apps read Prometheus Alertmanager through bounded, read-only tools, and silence alerts or end a silence only after a person approves the exact request. The [security model](security.md) explains execution controls, explicit Bypass, and the append-only, tamper-evident audit trail.

## Connect a server

The built-in **Alertmanager** connector (`alertmanager`) calls Alertmanager's API v2 under `/api/v2`: `GET` requests to fixed read paths with every parameter encoded, and, after an approval, the `POST` of a new silence or the `DELETE` that expires one. It lives beside the [Prometheus](prometheus.md) connector and takes the same settings:

- the **server URL**, with any path the API sits under: `https://alertmanager.example.com`, or `https://mimir.example.com/alertmanager` for the Alertmanager of Grafana Mimir. GateRook adds `/api/v2/…` itself and refuses a URL that already holds `/api/v2` or `/api/v1`. Use `https://`; plain `http://` reaches only this computer (`localhost`, `127.0.0.1`), for example through `kubectl port-forward`, or, [through an SSH tunnel](ssh-tunnels.md), only the SSH server's own computer, a container in its Docker included ([Docker mode](ssh-tunnels.md#a-server-in-docker-on-the-ssh-server)). Redirects are never followed;
- the **credentials**: none, a username and password (basic authentication, usually of a proxy in front of Alertmanager), or a bearer token, stored encrypted in GateRook;
- the **tenant** of the Alertmanager of Grafana Mimir or Cortex, sent as `X-Scope-OrgID`. Alertmanager answers for one tenant at a time, so the connection names one. Agents can't name another;
- a **CA certificate** for a server whose certificate a private CA signed. GateRook then trusts this CA as well as the system's.

Under **Advanced**, **Alerts per answer** (1,000) caps the alerts or silences of one answer, and **Server answer size** (16 MB) what GateRook reads of one answer.

**Test connection** reads the status (`/api/v2/status`), reports Alertmanager's version and its cluster's state, and counts the receivers (`/api/v2/receivers`). It warns, outside dev, when a server other than this computer answers without credentials: anyone who can reach it can read every alert and silence them.

While you fill in the form, GateRook offers `http://localhost:9093` when something answers there, and once the URL is in, it asks the server as Test connection does: it names the version, fills in the sign-in a server asks for in its `WWW-Authenticate` answer, says when Mimir needs a tenant, and for a URL without a path that finds nothing, tries `/alertmanager`.

## Tools

| Tool | What it does | Default mode |
| --- | --- | --- |
| `alertmanager_alerts` | Alerts with their labels, annotations, state, the silences and alerts that suppress them, times, fingerprint, receivers and `generatorURL` | Read only |
| `alertmanager_alert_groups` | Alerts as Alertmanager groups them for notification: each group's labels, receiver and alerts | Read only |
| `alertmanager_silences` | Silences with their matchers, times, creator, comment and state; one silence by its id | Read only |
| `alertmanager_status` | Version, start time, cluster state and peers, and the receivers' names | Read only |
| `alertmanager_create_silence` | A new silence, which stops notifications of the alerts its matchers match | Approval |
| `alertmanager_expire_silence` | Ends an active or pending silence now | Approval |

The modes are the same on every environment, prod included. Both changes are destructive: a silence keeps people from being notified, and an expiry sends notifications again. GateRook builds no request that posts alerts, updates an existing silence, or reads or reloads the configuration.

## Reads

`alertmanager_alerts` and `alertmanager_alert_groups` take `filter`, a list of matchers every alert must satisfy, written as Alertmanager's API reads them: a label name, one of `=`, `!=`, `=~` and `!~`, and the value in double quotes, such as `alertname="HighLatency"` or `severity=~"critical|page"`. A backslash escapes a quote or a backslash inside the value. Regular expressions are Go's RE2, which Alertmanager anchors at both ends. GateRook checks every matcher, and every regular expression with Go's syntax, before anything is sent: one Alertmanager wouldn't read is refused with the reason, where Alertmanager might answer an unquoted value with an empty list. `receiver` is a regular expression a receiver's name must match, and `active`, `silenced`, `inhibited` and `unprocessed` (alerts only) leave out the alerts of that kind when set to `false`; each is `true` by default.

`alertmanager_silences` takes the same `filter`: a silence is listed when it has each of these matchers exactly. Its `state` (`active`, `pending` or `expired`) is applied by GateRook, since Alertmanager can't filter by state; GateRook then reads up to 10,000 silences to find those of the state. `id` reads one silence.

`alertmanager_status` reads the status and the receivers and returns named fields only. The status' configuration holds the receivers' secrets — webhook URLs, SMTP passwords, Slack and PagerDuty keys — so none of it reaches the answer: not the configuration, not the route tree, not a receiver's setting, only the receivers' names.

An answer holds at most **Alerts per answer** and the endpoint's row limit; GateRook reads one more than it shows, so the answer says when there are more. In alert groups the row limit counts alerts. Within the endpoint's response size, items go from the end, and the answer says when it cut one. Labels, annotations, comments and names are untrusted data written by people and programs: control and invisible characters are made visible, and long values are cut to the endpoint's cell size. A `generatorURL` is shown without its user part, which may hold a password.

## Silences

`alertmanager_create_silence` takes:

- `matchers`: 1 to 20 objects `{name, value, isRegex, isEqual}`. `isRegex` is `false` and `isEqual` is `true` unless given, and the request states both. A label name is `[a-zA-Z_][a-zA-Z0-9_]*`; a value has at most 1,024 characters and no control or invisible character;
- `duration`, with its unit (`30m`, `2h`, `1h30m`), or `endsAt`, ISO 8601 with an offset;
- `startsAt`: now unless given; ISO 8601 with an offset, never in the past when the request is prepared, at most 7 days ahead;
- `comment`, which Alertmanager shows with the silence, at most 1,000 characters;
- `note`, the agent's word to the approver. It is shown as unverified and enters no request.

GateRook refuses a silence that could hide every alert, before any request exists (`<env>.alertmanager.silence-matches-everything`):

- every `=` or `=~` matcher has to name what it silences: no empty value (`team=""` matches every alert without the label), and no regular expression that matches the empty value (`.*`) or almost any value (`.+`, `\S+`, `[a-z]+`). GateRook tries each such pattern, anchored as Alertmanager anchors it, on the empty value and a set of arbitrary values; one that matches any of them is refused;
- at least one matcher is such a positive one: `!=` and `!~` alone match every alert but the ones they exclude.

A silence lasts at least a minute and at most what the policy allows, 24 hours unless it says otherwise, never more than 7 days (`silence-too-long`). Its length runs from its start to its end.

`createdBy` is GateRook's: `GateRook (<connection name>)`. No argument sets it, so Alertmanager's own list shows where every silence an agent asked for came from.

### What the approver sees

The exact `POST /api/v2/silences` with its JSON body; the matchers, start, end, length, creator and comment; and the alerts the silence would hide now, read from Alertmanager with the same matchers: their number by state and the first ten. When no alert matches, or the silence starts later, the approval says so. When the alerts can't be read, the approval says why and still shows the exact request.

After the approval, GateRook builds the request again from the call and the moment it was prepared, runs it only when it is the request that was approved, and refuses it when the silence would already have ended. It posts it once, on a connection of its own. A start that has passed by then is Alertmanager's to move to the moment it receives the silence, which only shortens it. When the answer is lost after the request may have arrived, the outcome is unknown and GateRook doesn't send it again; the agent is told to look for it first with `alertmanager_silences` and the same matchers: a silence by `GateRook (<connection name>)` with the same end is that one.

### Expiring a silence

`alertmanager_expire_silence` takes the silence's `id`. Preparing it reads the silence and refuses one that has expired. The approver sees the exact `DELETE /api/v2/silence/<id>`, the silence's matchers, comment, creator, start, end and last update, whether it ends now or, still pending, never starts, and the alerts it silences now. The approval pins the silence's last update and state: when either changed before the approval runs — the silence was extended, edited or ended — nothing is sent. A pending silence that merely started meanwhile is the same silence, and it is ended as approved. Otherwise the `DELETE` is sent once; a lost answer is an unknown outcome, which `alertmanager_silences` with the `id` resolves.

## Policy

The policy section **Alertmanager** has two settings per environment. Connection, endpoint and tool overrides can only make them stricter.

| Setting | Default | Meaning |
| --- | --- | --- |
| Longest silence (`maxSilenceHours`) | 24 h | From 1 to 168 hours. An override can only shorten it. |
| Matchers every silence must include (`requiredMatchers`) | None | Matchers such as `env="dev"` that each new silence must hold exactly as written. An override can only add to the list. |

A required matcher must appear among the silence's matchers with the same name, value and operator: `env="dev"` isn't satisfied by `env=~"dev"`. Denials are named after the section: `<env>.alertmanager.silence-too-long` and `<env>.alertmanager.silence-required-matchers`, besides `silence-matches-everything`.

## What it doesn't limit

GateRook has no list of alerts or receivers a connection may silence: within the rules above, a silence's matchers decide what it hides, for everyone who receives those notifications. The approval and the policy's required matchers are what keep a silence in its place; scope the credentials on the server or its proxy as well, for example a tenant of Mimir's Alertmanager per team.

## Verify

The connector's tests run against a fake of the API v2 in every build. For a real server, start the opt-in [Prometheus and Alertmanager services](../test-services/README.md#prometheus) with `scripts/test-services.sh up prometheus` and run `AlertmanagerIT` with `-Pservices,prometheus-it`. It covers Alertmanager 0.35.0 without authentication and without clustering; the Alertmanager of Grafana Mimir and Cortex, clustered servers and authenticating proxies are not tested. JVM checks do not establish native-image or installer compatibility.

Alertmanager documents its [concepts and silences](https://prometheus.io/docs/alerting/latest/alertmanager/) and its [API v2](https://github.com/prometheus/alertmanager/blob/main/api/v2/openapi.yaml).
