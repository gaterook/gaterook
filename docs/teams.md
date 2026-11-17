# Team features

Team features let people of one company share a GateRook endpoint with teammates without handing over its credentials. They are opt-in: without signing in, nothing in GateRook changes. This document is the contract of the core's `teams` module, the `teams-protocol` library and the Team Service client. The Team Service is a GateRook service at `https://teams.gaterook.com`; its server is not part of this repository.

## 1. Two ways to share

| | Remote access (default) | Copy |
| --- | --- | --- |
| What travels | Tool definitions to the recipient, tool calls to the host, masked results back | A sealed package: the endpoint, its connections and their secrets |
| Where calls run | On the host's GateRook, from the host's network, with the host's credentials | On the recipient's GateRook |
| Credentials on the recipient's computer | Never | Encrypted, never shown, exported or handed to agents |
| Revocation | Immediate, enforced by the host | Enforced by the recipient's GateRook on receipt, and by a lease that only the source renews |
| Works while the host is offline | No | Until the lease ends |

A credential that a program uses on a computer can be extracted by the person who fully controls that computer. Remote access is the only mode in which a recipient can't see a credential at all, so it is the default and the only mode for production endpoints unless a team admin allows copies.

## 2. Trust model

- **The Team Service** keeps accounts, teams, invitations, emails, presence and signaling, issues TURN credentials and stores signed statements. It never receives a secret, a connection setting, a tool argument or a result, and nothing trusts it for a key, an identity or an approval: every statement it relays is verified by the receiving GateRook against keys that GateRook verified itself.
- **Identity providers** (Google Workspace, Microsoft Entra work or school accounts) vouch for people. Their ID tokens are checked with their own published keys.
- **Device keys** are the root of every decision on a computer: offers, approvals, leases, revocations and peer sessions are signed by a device key that the counterpart pinned after verifying its certificate.
- **The person** decides every share on the source's computer, after the verified identity, organization and device of the requester are shown, with OS user verification.

## 3. Identity and sign-in

GateRook is a native public client of Google and Microsoft (RFC 8252): the system browser, a loopback redirect to a one-time listener on `127.0.0.1` (Google) or `localhost` with path `/callback` (Entra), PKCE with `S256`, a random `state` and the ID token's `nonce`. The renderer names a sign-in by its id only; Electron main asks the core for its page (`GET /internal/team-sign-ins/{id}/authorization`) and opens it. The listener answers one request on its path and Host only, with a page that sets no referrer and allows no script.

- Accounts are found by the identity provider's key (Google `sub`; Entra `tid` and `oid`), never by email.
- A company needs a work account: Google Workspace (`hd`) or an Entra tenant member. Personal Google accounts can create and join groups. Microsoft consumer accounts are refused.
- Entra's registration sets `removeUnverifiedEmailClaim`; addresses are compared after normalization (trimmed, lowercased, IDNA ASCII domain).
- A sign-in of another account on the same home gets a new device key; one key never serves two accounts. Signing in again as the account the key serves keeps it. Signing out ends the session, deletes the identity provider's refresh token (revoked at Google) and keeps the device key unless the person removes this device.

## 4. Device keys, certificates and pins

Each home has one P-256 **device key**; its id is the RFC 7638 thumbprint. Its private half is sealed with AES-256-GCM under the master key's `team-seal` purpose key, bound to its table, row and column, and the row carries a row MAC. The device key, the identity provider's refresh token and the Team Service tokens are never part of a backup or an export: a restored home is a new device.

A **device certificate** binds a key to a person:

- The **cic** (client instance claims) names the purpose (`enroll`, `accept`, `reconfirm`), the device's public key, a context (the Team Service challenge, or the id of the request it accompanies), a time and random bytes. The ID token's `nonce` is the base64url SHA-256 of the cic's JCS form (the OpenPubkey pattern).
- The device signs the token and the cic. A verifier checks the cic, the provider's issuer and audience rules, the token's signature with the provider's own keys, the nonce, and the device's signature; for `accept` and `reconfirm` also the context and freshness. The token's `exp` is not checked: a certificate proves a binding at `iat`, it is not a session.
- Key sets are fetched only from the providers this build pins (Google's, and Entra's per tenant), never from an address a peer or the Team Service names; they are cached as their headers allow, at most a day, and fetched again for an unknown `kid` at most every five minutes.

A verified (account, device) pair is **pinned** with the time it was first verified, the token's `iat` and the certificate's hash, under a row MAC. Later statements of that device verify against the pin alone. A device id that appears with another account is refused; a revoked device stays a tombstone and is never pinned again; a new device of a known account is marked **New device** on its first grant. A **security code** (83 bits of SHA-256 over both device ids) lets two people compare devices out of band. Counterparts reconfirm with the identity provider periodically (every 30 days by default, 7 for production), so a person who left the company loses access when their identity provider stops vouching for them.

## 5. Team Service sessions

Enrollment sends the `enroll` certificate whose context is a single-use challenge, with a DPoP proof (RFC 9449) of the same key and a few facts about the device (a short name, the platform, the GateRook version, the key class, whether the master key is protected by the OS). Every later request carries the access token and a DPoP proof with `ath`; a `use_dpop_nonce` answer is retried once with the server's nonce. The access token lives in memory only; the refresh token is sealed like the device key and rotates on every use, single-flight, since a refresh token used twice ends the session. Before the service's revalidation deadline the core asks the identity provider for a fresh ID token and sends it; when the provider refuses, the person signs in again.

## 6. Organizations, teams and sharing

**Organizations** are administered in the app (Team › Organization):

- A **company** is bound to one or more Google Workspace domains or Entra tenants, its **sources**. Its creator's domain or tenant is the first; an admin binds another while signed in with an account of it. Accounts of a source may ask to join or be invited; other addresses only when the admins turn on **external members**.
- A **group** is created by anyone signed in and admits invited addresses only.
- An organization has many **teams**, whose members are organization members. A person may belong to any number of organizations and teams.
- Roles: an organization's owners (delete it, manage owners), admins (members, roles, invitations, join requests, teams, sources, external members, policy, share metadata, the audit log, members' devices) and members; team admins manage their team's membership.
- **Policy** belongs to the organization; a team may override it with stricter values only. Removing a member takes a member-removal statement signed by the admin's device, and ends their grants in the organization.

**Sharing:**

1. The source creates an **offer** (signed by the source's device) in an organization and optionally one team: the share id, mode, environment, title, invitees (each marked internal or external), the update rule and the expiry. The Team Service emails each invitee, with one text for people who already use team features and another for new people. Emails carry no secret and no connection detail, and accept nothing by themselves.
2. The invitee accepts in GateRook and confirms their identity: an **access request** signed by their device, with an `accept` certificate whose context is the request's id. The identity provider must vouch for the invited address (a verified email, or Entra's user name).
3. The source's GateRook verifies the certificate and the request itself, pins the device, and sorts the recipient: **internal** only when their verified Workspace domain or Entra tenant equals the source's **own** and they are no guest; everyone else is **external**, approved only when the signed offer named that address as external and the policy allows external recipients in the share's environment. A binding the Team Service reports never widens who is internal. The source sees the person, organization, device, security code and the External mark, and approves with user verification: an **approval** signed by the source's origin device, naming the recipient device and, for remote access, the catalog's hash.

**Proxies.** Admins can make members' GateRook apps proxies of the organization, so its apps form a distributed network rather than point-to-point links. A **relay** carries the GSP/1 sessions of two members who can't reach each other directly; it holds no key and sees only ciphertext and its size, and a relayed handshake binds the relay's device id in place of the per-leg DTLS fingerprints. A **serving proxy** serves shares that opt in when their source is offline or out of reach, from a copy sealed for the proxy device (never production unless policy allows), with the same allowlist, ceilings and approvals; a change through a proxy waits for the source's approval by default. An admin's `proxy-designation` statement names the member and the roles; the member's own device accepts with user verification and a `proxy-acceptance` statement, after checking the admin's device certificate against the identity provider's keys. The member can stop at any time.

**Shares follow the endpoint.** The host's core watches the shared endpoint, its connections and their secrets; a change becomes a new share version a few seconds later, signed by the host's device, sent over live peer sessions and announced through the Team Service to recipients that are offline. In remote access, removals, stricter modes, changed descriptions and changed settings or secrets apply at once (nothing about credentials travels). In a copy, rotated secrets, removals, stricter modes and changed addresses that stay in the same reach category (public internet, private network, this computer, SSH tunnel) apply at once; a change of reach category, new recipient-bound items and relaxed transport security wait for the recipient's review. New tools and connections, and looser modes, follow the share's update rule: automatically outside production by default, otherwise after the host confirms with user verification. A loosened mode never passes the share's ceiling for teammates.

## 7. Remote access

The recipient's GateRook adds a **peer endpoint** connection: it names the share, the host's account and device and the grant, holds no secret, and its tools come from the host's signed, versioned **remote catalog** (tool names, descriptions, schemas, annotations, the host's classification and mode, the settings a connector shows to every agent). The recipient's modes are Off, Forward (the host's rules decide) and Approval; never Bypass. A changed tool definition goes to Approval until the recipient reviews it. An endpoint that holds peer tools can't be shared onwards, exported or published through the tunnel.

The host's core receives calls through a **peer ingress**, never an HTTP listener, under the principal `TEAM_PEER` (the recipient's account, device, grant and share). For each frame it checks the session, the grant in its own table, the session's state (restricted until the recipient's reconfirmation is current and, for an "ask me each time" share, an access window is open), the recipient's budgets, and that the call targets an offered tool within its mode ceiling. A call that would resolve to a peer tool of the host itself is refused: grants don't chain. Then the call takes the ordinary path: schema, classification, policy, audit, approvals and masking. Approvals of remote calls are the host's, with the requester named. The host can pause a share, disconnect a session, or stop all remote access at once.

## 8. Copies

A package wraps the endpoint-share payload unchanged, with the share, source, grant, terms and trust hints, and is signed by the source's device. It travels only over a peer session, never through the Team Service, and is reviewed and imported inside the core: everything the share import refuses or turns into Setup required stays so; secret-store references and free-form driver options are refused; "this computer's own credentials" (cloud CLI sign-ins, kubeconfig contexts) become items the recipient sets up. The endpoint and connections a package creates are **shared objects** of the grant: settings hidden by default, no edits except recipient-bound items and trust decisions, modes only stricter, no export, backup, duplicate or onward sharing. Their secrets are wrapped by a **grant key** kept beside the master keyset and never backed up, so wiping a grant destroys its key.

## 9. Revocation and leases

A revocation is signed and goes by every path at once: through the Team Service and over a live peer session. Remote access ends at the host before the next frame. A copy is wiped when the recipient's GateRook receives the revocation; each copy grant also has a **lease** (7 days by default, at most 3 for production) that only the source's origin device renews, so a recipient who stays offline, or a Team Service that withholds a revocation, loses access when the lease ends. Trusted time is the later of the system clock, the last verified signed time and a monotonic count since start, so turning the clock back doesn't extend a lease. A recipient answers with a signed receipt. Revoking a copy offers rotation, because a copy someone extracted can't be recalled.

## 10. Peer transport (GSP/1)

Peer sessions run over WebRTC data channels in a sandboxed, hidden renderer that carries ciphertext only; the core holds every key. The Team Service relays signaling and issues short-lived TURN credentials; the TURN relay refuses private, loopback, link-local and metadata addresses.

GSP/1 is a three-message handshake (`hello`, `reply`, `finish`) that authenticates both device keys over a fresh **X-Wing** exchange (X25519 with ML-KEM-768), binds the DTLS fingerprints of the data channel and the rendezvous, and derives session keys with HKDF-SHA256. Frames are AES-256-GCM with a 64-bit sequence number in a clear header (type, sequence, length), the nonce derived from the sequence; out-of-order, replayed or oversized frames end the session. The initiator rekeys every 2^20 frames or 60 minutes. A broken transfer starts again with new keys.

## 11. Signed statements and cryptography

Statements are compact JWS with ES256 only, a protected header of exactly `alg`, `kid` (the device id) and `typ` (`gaterook-<type>+jws`), and a payload in JCS (RFC 8785) form with integers only, checked to be canonical. Types: offer, access request, approval, catalog, package, lease, revocation, receipt, window, device revocation, member removal, proxy designation, proxy acceptance. Every payload carries `v`, `id`, `type`, `iat`, the organization (`org`) and, when it concerns one team, `team`. JSON is parsed strictly: duplicate members, unknown members, depth over 32 and oversized documents are refused.

## 12. Configuration

| Property | Meaning |
| --- | --- |
| `gateway.teams.url` | The Team Service (default `https://teams.gaterook.com`) |
| `gateway.teams.google.client-id`, `gateway.teams.google.client-secret` | GateRook's Google desktop client. The client id is built in; Google requires the secret at its token endpoint even for desktop apps and calls it not confidential there, but a build supplies it rather than the source. Without it, Google sign-in isn't offered, while Google certificates of teammates still verify |
| `gateway.teams.entra.client-id` | GateRook's multitenant Entra application (built in) |
| `gateway.teams.test.*` | A fixed identity provider for development and tests (`enabled`, `issuer`, `client-id`, `key-set`, `authorize`, `token`); never set in releases |

A provider without a client id is not offered. Team features use the system's proxy settings for the Team Service and the identity providers, follow no redirects, and send nothing about the computer beyond the facts listed in section 5.

## 13. Admin API

| Route | Use |
| --- | --- |
| `GET /api/teams/status` | Offered providers, the signed-in account, this home's device |
| `POST /api/teams/sign-ins` `{provider, account: same\|new}` | Starts a sign-in |
| `GET` / `DELETE /api/teams/sign-ins/{id}` | Its state; cancel |
| `GET /internal/team-sign-ins/{id}/authorization` | Electron main: the page to open |
| `POST /api/teams/sign-out` `{removeDevice}` | Signs out |
| `GET` / `POST /api/orgs`, `GET` / `PATCH` / `DELETE /api/orgs/{org}` | Companies and groups (`PATCH` with `If-Match`) |
| `POST /api/orgs/{org}/sources`, `DELETE /api/orgs/{org}/sources/{source}` | A company's domains and tenants |
| `POST /api/orgs/{org}/invitations`, `PATCH` / `DELETE /api/orgs/{org}/members/{account}`, `POST /api/orgs/{org}/leave` | Members and roles |
| `POST` / `GET /api/orgs/{org}/join-requests`, `POST /api/org-join-requests/{id}/decision` | Requests to join a company |
| `GET /api/org-invitations`, `POST /api/org-invitations/{id}/acceptance` / `decline` | The person's invitations |
| `POST /api/orgs/{org}/teams`, `PATCH` / `DELETE /api/orgs/{org}/teams/{team}`, `PUT` / `DELETE /api/orgs/{org}/teams/{team}/members/{account}` | Teams |
| `GET` / `PUT /api/orgs/{org}/policy`, `GET` / `PUT /api/orgs/{org}/teams/{team}/policy`, `GET /api/orgs/{org}/audit` | Policy and the audit log |
| `GET` / `POST /api/teams/shares`, `GET /api/teams/shares/{share}/requests` | Shares offered from this computer; requests as this computer verified them |
| `POST /internal/teams/shares/{share}/requests/{request}/approval` | Electron main only, after the person verified themself (Touch ID, or main's own confirmation) |
| `POST /api/teams/requests/{request}/denial`, `POST /api/teams/shares/{share}/pause`, `POST /api/teams/shares/{share}/revocation`, `POST /api/teams/grants/{grant}/revocation` | Deny, pause or resume, revoke |
| `POST` / `DELETE /api/teams/grants/{grant}/window`, `GET /api/teams/window-requests` | Access windows of "ask me each time" shares |
| `GET /api/orgs/{org}/proxies`, `PUT` / `DELETE /api/orgs/{org}/proxies/{account}` | An organization's proxies; admins designate and withdraw |
| `POST /internal/teams/orgs/{org}/proxy-acceptance` | Electron main only, after user verification: this computer accepts the role |
| `GET /api/teams/proxy-roles`, `POST /api/teams/proxy-roles/{org}/stop`, `GET /api/teams/relays` | This computer's roles and the sessions it relays |

An organization has up to 5 members unless support raised its limit; inviting past it answers "Member limit reached" with the support address.
| `GET /api/teams/devices` | The account's devices |

A sign-in's progress arrives as `team.sign-in` events on `/api/events`, and a teammate asking the host to open access as `team.window-request`.
