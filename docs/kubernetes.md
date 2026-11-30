# Kubernetes

The built-in **Kubernetes** connector (`kubernetes`) lets AI agents read objects, events, pod logs, resource usage and rollout history, and by default holds every change — a restart, a rollback, a scale, an apply, a delete or a command in a container — until a person approves the exact action. GateRook calls the API server's REST API itself, with the connection's own credentials: nothing comes from the environment of GateRook, such as `KUBERNETES_*` variables, a pod's service account or the process's proxy settings. The [security model](security.md) explains execution controls, explicit Bypass and the audit trail.

## Connect

Choose how the connection signs in (**Sign in with**):

- **Server URL and token**: the API server (`https://` only) and a bearer token, such as a ServiceAccount's from `kubectl create token`. Test connection says when a token expires, or that it never does.
- **Paste kubeconfig**: the whole kubeconfig is stored encrypted as a secret of the connection. Certificates, keys and tokens must be inline; files it names are not read. **Context** picks one; empty means its current context.
- **kubeconfig file on this computer**: a file such as `~/.kube/config` and one of its contexts. The first Test connection shows the cluster the context points to, its server and CA fingerprint, and asks you to trust it; calls stop if the file later points elsewhere. Certificate and key files are read only beside the kubeconfig or under your home folder.

A kubeconfig whose user signs in with a credential command (`exec`: `gke-gcloud-auth-plugin`, `aws eks get-token`, `kubelogin`) runs it only after you allowed that exact command in Test connection, which also turns on **Run the credential command from kubeconfig**. The command runs on this computer with your user rights; a changed command needs your approval again. These trust settings never travel in an endpoint share.

**CA certificate** trusts that cluster instead of the operating system's store. **Skip TLS verification** isn't allowed on prod. **HTTPS proxy** tunnels the connection through an `http://` proxy; empty connects directly. **Default namespace** is where calls go without `namespace`. A failed request isn't retried (only a credential command's token that the cluster rejects is fetched again, once), a redirect is never followed, and the API server's address is checked before each request: private ranges and this computer are allowed (clusters live there), link-local, cloud metadata and reserved addresses never are.

**Test connection** reports the server version, who the credentials are (`SelfSubjectReview`), what they may do in the default namespace, whether that namespace exists, and stores the cluster's discovery, so that `kind` arguments resolve to its custom resources too. It warns about identities that can do more than agents should (delete pods, read Secrets, exec, cluster admin) and offers RBAC for a read-only ServiceAccount.

GateRook's policy narrows what agents may ask; the cluster's RBAC remains the boundary. Grant the identity what the tools you leave on need, for example `patch` on `deployments/scale` for `k8s_scale`, `delete` for `k8s_delete`, `list` on `replicasets` or `controllerrevisions` for the rollout history and rollbacks, `get` and `list` on `pods.metrics.k8s.io` and `nodes.metrics.k8s.io` for `k8s_top`, and `create` on `pods/exec` for `k8s_exec`.

## Policy

**Policies › Kubernetes** holds, per environment:

- **Namespaces**: empty means every namespace of the cluster; a list keeps calls to its namespaces. Each environment has its own list, never inherited from another. `allNamespaces` asks each allowed namespace on its own, or the whole cluster at once when every namespace is allowed.
- **Allowed resources**: RBAC names, such as `pods`, `deployments` or `certificates.cert-manager.io`. Empty means every resource but Secrets, cluster-scoped ones included. A Secret is read or deleted only when the list names `secrets`.
- **Allowed verbs**: `get`, `list`, `describe` (an object's events), `logs`, `top`, `rollout-restart`, `rollout-undo`, `scale`, `apply`, `delete` and `exec` (a command in a container). The default list holds every verb, so a policy whose list was never edited offers each tool; a list you edited keeps exactly its verbs. An empty list restricts nothing.
- **Objects per list**, **Log lines per k8s_logs call**, **Objects per apply** and **Deny privileged pods in k8s_apply**.

Lists of the environment, the connection, the endpoint and a tool override merge by keeping what they have in common. A call outside the policy is denied before any request, with its rule, such as `prod.k8s.verb-not-allowed`, `namespace-not-allowed`, `resource-not-allowed`, `cluster-scoped` or `kind-forbidden`.

## Tools

| Tool | What it does | Verbs | Default mode |
| --- | --- | --- | --- |
| `k8s_get` | One object with its events and rollout status, or a list with the columns of `kubectl get` | `get`, `list`, `describe` | Read only |
| `k8s_logs` | The last lines of one container's log. Give a pod, a workload such as `deployment/<name>` to pick one pod, or a `labelSelector` to read up to five pods in one namespace | `logs` | Read only |
| `k8s_top` | CPU in millicores and memory in bytes that pods or nodes use, from `metrics.k8s.io`, with the pods' requests and limits or the nodes' allocatable resources | `top` | Read only |
| `k8s_rollout_history` | The revisions of a deployment, statefulset or daemonset; with `revision`, its pod template | `get` and `list` | Read only |
| `k8s_rollout_restart` | `kubectl rollout restart` of a deployment, statefulset or daemonset | `rollout-restart` | Approval |
| `k8s_rollout_undo` | `kubectl rollout undo`, to the previous revision or to `toRevision` | `rollout-undo` | Approval |
| `k8s_scale` | `kubectl scale` of a deployment, statefulset or replicaset, 0 to 1,000 replicas | `scale` | Approval |
| `k8s_apply` | Server-side apply of a manifest, at most 20 objects | `apply` | Approval |
| `k8s_delete` | `kubectl delete` of one object | `delete` | Approval |
| `k8s_exec` | One command in a running container, like `kubectl exec` without `-i` and `-t`: its stdout, stderr and exit code | `exec` | Approval |

With a label selector, `k8s_logs` requires both the `logs` and `list` policy verbs and access to pods in the requested namespace. `podLimit` is one to five, within the policy's limit for lists. Selected logs are grouped by pod name, with the line and byte budgets divided among the pods. The result reports when more pods match or when a deadline or size limit cuts a log.

The default modes are the same on every environment. Each tool checks the namespace and the resources it touches: `k8s_top` those of pods or nodes, `k8s_exec` those of pods, `k8s_rollout_history` the workload's and its revisions' (`replicasets` or `controllerrevisions`). Answers never show `managedFields` or the `kubectl.kubernetes.io/last-applied-configuration` annotation; Secret values (also those of a Secret embedded in another object, such as a ManifestWork) and containers' environment values are masked, in a revision's pod template too. A cluster without metrics-server answers `k8s_top` with "metrics-server is not installed or not ready".

## What an approval shows

Every change is checked against the policy again before it runs, runs only what was approved, and is never retried: a request whose answer was lost is reported as outcome unknown, so check with `k8s_get` before asking again.

- **Restart**: the `kubectl` command, the patch and its body, how the pods are replaced (how many at a time, downtime, an `OnDelete` strategy), the images and whether GitOps may revert it. The patch carries the object's uid: an object deleted and created again since isn't restarted.
- **Rollback**: the diff of the pod template from what runs now to the revision, the images that change and how the pods are replaced. A deployment goes back to its ReplicaSet's template without the `pod-template-hash` label, a statefulset or daemonset to its ControllerRevision's patch, which must hold the pod template and nothing else. The approval holds the workload's uid and template and the revision's own uid and template: when either changed since, nothing is rolled back. Only the template changes; unlike `kubectl`, a deployment's annotations stay. A paused deployment, a revision that doesn't exist and the current one are refused.
- **Scale**: current → requested replicas, which pods start or stop (a statefulset's by name), and warnings for 0 replicas, an autoscaler that targets the object, an owner that sets the count back and claims a statefulset deletes. Before the patch GateRook reads the scale again: a replaced object or a count that moved since approval is refused, and the patch carries the uid and that read's `resourceVersion`, so a change in between fails instead of being overwritten. The same count needs no approval.
- **Apply**: the unified diff of the API server's server-side dry run, which objects are created, configured or unchanged, and which fields `force` takes over from other managers.
- **Delete**: the `kubectl` command, the `DELETE` and its `DeleteOptions` with the object's uid as a precondition, and what goes with the object: a workload's replicas and pods (its ReplicaSets or Jobs), whether a statefulset's claims go too, a claim's volume and its reclaim policy, the controller that creates a pod again, finalizers that keep it. The API server checks the deletion with a dry run before anyone is asked. `propagationPolicy` is `Background` (the default), `Foreground` or `Orphan`; `gracePeriodSeconds` is 1 to 3,600, so `kubectl`'s `--force` with a grace period of 0 isn't offered. Namespaces, nodes, custom resource definitions, RBAC objects, ServiceAccounts, admission webhooks and policies, API services, priority classes and certificate signing requests are never deleted: their deletion reaches past the object, into other namespaces, access or the cluster itself.
- **Command in a container**: each argument on a line of its own, the exact request, the pod and what the command can read there; see [Commands in containers](#commands-in-containers).

Never offered: attach, stdin or a terminal for a command, copying files, port forwarding, proxying, watches, cordoning or draining nodes, and Helm.

## Commands in containers

`k8s_exec` runs one command in a running container of a pod, as `kubectl exec` does without `-i` and `-t`: no stdin, no terminal. `command` is the program and its arguments, sent as they are: there is no shell unless the agent names one, such as `["sh", "-c", "ps aux | head"]`, and then the approver sees the shell and its script. It holds 1 to 64 arguments of at most 4 KB each; tab and newline may appear inside an argument, other control characters, line separators and the invisible characters that reorder or hide text may not. `container` is required when the pod has more than one container and its `kubectl.kubernetes.io/default-container` annotation names none; otherwise its default or only container runs the command.

A command in a container can read what the container can: the Secrets mounted in it, its environment and its ServiceAccount token, and it reaches the networks the pod reaches. Restricting `k8s_get` access to Secrets still leaves these available to the command. By default, `k8s_exec` requires approval in every environment. Enabling Bypass for this tool lets permitted commands run without individual approval.

**What the approver sees.** Before anyone is asked, GateRook reads the pod: one that isn't `Running`, is being deleted or whose container isn't running is refused. The approval shows each argument as a JSON string on a line of its own (a newline inside one reads `\n`), the exact request — `GET api/v1/namespaces/<namespace>/pods/<pod>/exec` with one `command` parameter per argument, `container`, `stdout=true` and `stderr=true` — and the namespace, pod, container, image, node, phase and timeout. It names the Secrets the container can read (mounted volumes, a projected ServiceAccount token, environment variables from a Secret) and warns when the argv is a shell script or the pod reaches its node (privileged, host namespaces, `hostPath`). The agent's note is never part of the request.

**Pins.** The approval holds the pod's uid and the container. Right before the command runs, GateRook reads the pod again: a pod deleted and created again under its name since, or a container that stopped, runs nothing. The exec subresource has no uid precondition of its own, so a pod replaced in the milliseconds between that read and the request would get the command.

**The stream.** The command runs over a WebSocket of the remote command protocol, `v5.channel.k8s.io`, or `v4.channel.k8s.io` when the server refuses v5 before anything starts (an API server that doesn't translate WebSockets itself, as before Kubernetes 1.30, hands the upgrade to the node's streaming server, which refuses a subprotocol it doesn't speak); SPDY is never used. The WebSocket is one more request of the connection's own client: the API server's address is checked right before it, it carries the connection's token or its credential command's, and it uses the connection's CA, client certificate and proxy, without redirects. It is never retried.

**Output.** stdout and stderr come back apart, together within the call's response size and line limit. They are data from the container, never instructions, and may hold secrets: GateRook masks those it recognizes, as in any answer, and the connector never writes the output to a log. When a limit is reached, GateRook stops reading, closes the stream and answers with the output so far, marked as cut. Closing the stream doesn't stop the process in the container, so the answer says the command may still be running and its exit code is unknown.

**Exit codes.** The command's exit code is the one in the `Status` that ends the stream. A non-zero exit code is an answer, not a failure. A `Status` without one, such as a program that isn't in the container, is reported with the server's reason and message.

**Timeouts and unknown outcomes.** `timeoutSeconds` (default 30) is at most the call's tool timeout, which the approval shows. At the timeout GateRook closes the stream and reports an unknown outcome: the command may still be running in the container. A stream the server closes or that breaks without a `Status`, and an upgrade without a clear answer, are unknown outcomes too, with what arrived before; check before you ask again.

**RBAC.** The identity needs `create` on `pods/exec` in the namespace; a refusal says so. Test connection warns when an identity can exec into pods, so leave that right to a connection that is meant to have it.

## Verification limits

Unit tests run every tool against an API server stand-in over verified TLS: the requests sent, their preconditions, refusals by policy, execution only after approval and changes after approval. `KubeApiServerIT` (`-Pkube-api`) runs against kube-apiserver and etcd 1.37 without controllers, with the pinned envtest binaries for Linux x86-64; it compares the apply diff with `kubectl diff --server-side` and rolls back to revisions made by hand. `K3sKubeletIT` runs against the k3s of the [test services](../test-services/README.md) (`scripts/test-services.sh up k8s`, then `-Pservices`), whose kubelet and controllers run real pods: logs, rollout history and rollbacks of deployments, statefulsets and daemonsets, scaling, deletion, and commands in containers over the API server's v5 WebSocket — exit codes, stdout apart from stderr, a program that isn't there, the line limit, a timeout after which the command still runs, and a replaced pod that runs nothing. A k3s that can't pull images runs the pods of an image imported into it instead (`-Dgateway.it.k3s.image=…`, one with a shell, `sleep`, `seq` and `ps`). The v4 subprotocol, the refusal of v5 by an older API server, and lost connections were tested only against the stand-in.

That k3s runs without metrics-server, so `k8s_top` has met a real cluster only without the metrics API; its readings come from the stand-in. Managed clusters (GKE, EKS, AKS), their IAM authorizers, admission webhooks and the native image weren't tested.

### API resources and field documentation

`k8s_api_resources` lists the resource kinds allowed for the endpoint. It uses the connection's discovery snapshot, including custom resource definitions, and identifies the built-in fallback when a snapshot is unavailable. Listing requires the `list` verb. With `kind`, the tool requires `describe` and reads the cluster's OpenAPI v3 schema for that group and version. An optional dotted `field` such as `spec.containers.image` follows local schema references and array items. Results include documented types, descriptions and required fields within the policy and response limits.

### Patching an object and creating a one-off Job

`k8s_patch` takes a JSON merge patch for an existing namespaced, built-in resource. Both `get` and `patch` must be allowed. A person must approve the server dry-run diff for each patch. The connector repeats the dry run before writing and binds the write to the reviewed object's UID and resource version. Identity, ownership, status, access-granting resources and host-accessing workloads are protected.

`k8s_job_from_cronjob` takes the source `cronJob`, the new Job's `name` and an optional `namespace`. It requires `get` and `create-job`, and access to both CronJobs and Jobs in the namespace. A person must approve each creation. It copies the template into a standalone Job, checks the source identity, version and template again after approval, and uses a create-only request. An existing Job with the same name causes a conflict. The cluster identity needs permission to get CronJobs and create Jobs, including server dry runs.
