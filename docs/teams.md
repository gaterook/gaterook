# Team features

Team features let people of one company share a GateRook endpoint with teammates without handing over its credentials. They are opt-in: without signing in, nothing in GateRook changes. This document is the contract of the core's `teams` module, the `teams-protocol` library and the Team Service client. The Team Service is a GateRook service at `https://teams.gaterook.com`; its server is not part of this repository.

## What this build implements

The sections below describe the whole design. This build implements the part on the left; the rest is specified here and not built, and no section should be read as a promise that it runs.

| Built | Specified, not built |
| --- | --- |
| Sign-in, the device key, certificates, pins and the Team Service session (sections 3–5) | Reconfirmation of counterparts with their identity provider (section 4) |
| Organizations, teams, roles, policy, invitations and join requests, administered in the app; the Team Service keeps them and applies the policy (section 6) | The recipient's side of a share: accepting it in the app, the peer endpoint connection, the recipient's own modes and approvals (sections 6 and 7) |
| The host's side of remote access: offering an endpoint, verifying requests, approving, access windows, pausing, revoking, the remote catalog and the peer ingress (sections 6, 7 and 9) | Pushing a changed catalog over live sessions and announcing it through the Team Service (section 6) |
| The GSP/1 handshake and frames, sessions and relays inside the core, exercised by the tests over an in-memory link (section 10) | The transport that carries a session between two computers: WebRTC, signaling and TURN (section 10). Until it exists, no teammate's call reaches a host |
| Designating a member as a proxy, and the member's computer accepting or stopping the role (section 6) | Serving proxies, copies and leases (sections 6, 8 and 9). A share is always remote access |
| What waits for the person, read from the Team Service when the app asks (section 6) | Receiving the Team Service's events on a computer: a removed member, a revoked device, a request the moment it arrives |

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
- **The person** decides every share on the source's computer, after the verified identity, organization and device of the requester are shown, with OS user verification. Everything that gives someone access or widens it is a **confirmed action** (section 6): the desktop app's main process shows the core's own description of it in the operating system's prompt, and the app's page, which can only narrow access, has no route that grants it.

## 3. Identity and sign-in

GateRook is a native public client of Google and Microsoft (RFC 8252): the system browser, a loopback redirect to a one-time listener on `127.0.0.1` (Google) or `localhost` with path `/callback` (Entra), PKCE with `S256`, a random `state` and the ID token's `nonce`. The renderer names a sign-in by its id only; Electron main asks the core for its page (`GET /internal/team-sign-ins/{id}/authorization`) and opens it. The listener answers one request on its path and Host only, with a page that sets no referrer and allows no script.

- Accounts are found by the identity provider's key (Google `sub`; Entra `tid` and `oid`), never by email.
- A company needs a work account: Google Workspace (`hd`) or an Entra tenant member. Personal Google accounts can create and join groups. Microsoft consumer accounts are refused, and so are guests of an Entra tenant: the Team Service takes no sign-in from a guest, and wherever a guest's identity is seen all the same, it counts as external and its user name vouches for nothing.
- Entra's registration sets `removeUnverifiedEmailClaim`; addresses are compared after normalization (trimmed, lowercased, IDNA ASCII domain).
- A sign-in of another account on the same home gets a new device key; one key never serves two accounts. Signing in again as the account the key serves keeps it. Signing out ends the session, deletes the identity provider's refresh token (revoked at Google) and keeps the device key unless the person removes this device.

## 4. Device keys, certificates and pins

Each home has one P-256 **device key**; its id is the RFC 7638 thumbprint. Its private half is sealed with AES-256-GCM under the master key's `team-seal` purpose key, bound to its table, row and column, and the row carries a row MAC. The device key, the identity provider's refresh token and the Team Service tokens are never part of a backup or an export: a restored home is a new device.

A **device certificate** binds a key to a person:

- The **cic** (client instance claims) names the purpose (`enroll`, `accept`, `reconfirm`), the device's public key, a context (the Team Service challenge, or the id of the request it accompanies), a time and random bytes. The ID token's `nonce` is the base64url SHA-256 of the cic's JCS form (the OpenPubkey pattern).
- The device signs the token and the cic. A verifier checks the cic, the provider's issuer and audience rules, the token's signature with the provider's own keys, the nonce, and the device's signature; for `accept` and `reconfirm` also the context and freshness. The token's `exp` is not checked: a certificate proves a binding at `iat`, it is not a session.
- Key sets are fetched only from the providers this build pins (Google's, and Entra's per tenant), never from an address a peer or the Team Service names; they are cached as their headers allow, at most a day, and fetched again for an unknown `kid` at most every five minutes. After a fetch that failed, the same address isn't asked again for five minutes, and keys kept past their age are used for at most two days. At most 64 key sets are remembered, the least recently used one going first, since an Entra tenant is named by a token nobody verified yet.
- A Google address counts as verified only when the token carries a Workspace domain (`hd`) or the address is a `gmail.com` one: for other addresses `email_verified` says nothing about who owns the mailbox. A guest's user name vouches for no address.

A verified (account, device) pair is **pinned** with the time it was first verified, the token's `iat` and the certificate's hash, under a row MAC. Later statements of that device verify against the pin alone. A device id that appears with another account is refused; a revoked device stays a tombstone and is never pinned again; a new device of a known account is marked **New device** on its first grant. A **security code** lets two people compare devices out of band: each device has a fingerprint of five groups of five digits (83 bits of SHA-256 over its id), and the code is both fingerprints, the device with the lower id first. One fingerprint per device means that someone who can make devices for both people still has to match one half exactly. Counterparts reconfirm with the identity provider periodically (every 30 days by default, 7 for production), so a person who left the company loses access when their identity provider stops vouching for them; this build doesn't ask for reconfirmation yet, so until then a person who left loses access when an admin removes them or the host revokes.

Every row that decides something here (the device, the account, pins, shares, grants, proxy roles) is written together with its MAC in one transaction, and a row that doesn't verify counts as absent: a grant edited outside GateRook lets nobody in. A MAC says that GateRook wrote a row, not that the row is the latest: someone who can write this home's database file can put back a row as GateRook wrote it earlier (a grant before it was revoked). That takes the person's own account on the computer, which can use the endpoint's credentials anyway.

## 5. Team Service sessions

Enrollment sends the `enroll` certificate whose context is a single-use challenge, with a DPoP proof (RFC 9449) of the same key and a few facts about the device (a short name, the platform, the GateRook version, the key class, whether the master key is protected by the OS). Every later request carries the access token and a DPoP proof with `ath`; a `use_dpop_nonce` answer is retried once with the server's nonce. The access token lives in memory only; the refresh token is sealed like the device key and rotates on every use, single-flight, since a refresh token used twice ends the session. The service wants the identity provider's word again within a day of the last time. A running core asks the provider for a fresh ID token and sends it when the deadline is less than 18 hours away, so about every six hours, and looks for the first time a few seconds after it starts: a deadline that passed while the app was closed is met right away. When the service answers a request with `revalidation-required`, the core does the same and sends the request once more; nobody signs in again for that. When the provider refuses, the account says "sign in again" with its deadline, and sharing goes on until then. A refresh token the identity provider rotated is stored before it is used, and what a revalidation answers is written only while the same account is still signed in. Every request to the Team Service or an identity provider has a deadline of 30 seconds and a bounded answer, and none is made under the monitor that guards the sign-in state: a refresh holds only its own single-flight lock.

Signing in as another account, signing out, and the Team Service ending the session each close every peer session and relay of this home at once. **Sign out and remove this computer** does more, while the key still exists: every share offered from here ends with a signed revocation, and the service is told with a signed `device-revocation` that this computer is no device of the account any more (an account in no organization has nobody to tell). Then the key is deleted, and a later sign-in is a new device. A share is served only under the device key that signed its offer: what another account offered from this home before serves nobody, and its grants are ended when that is noticed.

## 6. Organizations, teams and sharing

**Organizations** are administered in the app (Teams › People):

- A **company** is bound to one or more Google Workspace domains or Entra tenants, its **sources**. Its creator's domain or tenant is the first; an admin binds another while signed in with an account of it. Accounts of a source may ask to join or be invited; other addresses only when the admins turn on **external members**.
- A **group** is created by anyone signed in and admits invited addresses only.
- An organization has many **teams**, whose members are organization members. A person may belong to any number of organizations and teams.
- Roles: an organization's owners (delete it, manage owners), admins (members, roles, invitations, join requests, teams, sources, external members, policy, share metadata, the audit log, members' devices) and members; team admins manage their team's membership.
- **Policy** belongs to the organization; a team may override it with stricter values only. Removing a member takes a member-removal statement signed by the admin's device, which names the member by the identity provider's account key, and ends their grants in the organization at the Team Service, which stops arranging sessions for them. A host's own record of such a grant ends when the host revokes it or it expires: hosts don't receive the service's events in this build.

**Sharing:**

1. The source creates an **offer** (signed by the source's device) in an organization and optionally one team: the share id, mode, environment, title, invitees (each marked internal or external), the share's three settings (below) and the expiry (at most 365 days, 90 for production). The host chooses the tools and, for each, the most a teammate's call of it may run in (its **ceiling**). The Team Service emails each invitee, with one text for people who already use team features and another for new people. Emails carry no secret and no connection detail, and accept nothing by themselves.
2. The invitee accepts in GateRook and confirms their identity: an **access request** signed by their device, with an `accept` certificate whose context is the request's id. The identity provider must vouch for the invited address (a verified email, or the user name of an Entra member who is no guest).
3. The source's GateRook verifies the certificate and the request itself, and sorts the recipient: **internal** only when their verified Workspace domain or Entra tenant equals the source's **own** and they are no guest; everyone else is **external**, approved only when the signed offer named that address as external, and never for a production endpoint. A binding the Team Service reports never widens who is internal: in a company of several domains or tenants, a colleague of another one is external to this host, since only the identity provider's word about a person can be checked here, and it names their domain or tenant, not the company. So is everyone for a host with a personal account, which has no organization at all; such a host shares no production endpoint. The app asks one question for a whole share, whether people outside the sharer's own organization may accept, pre-set by the addresses, and marks every invitee accordingly; who is inside is decided when they ask. The organization's policy (sharing on or off, external recipients, the longest expiry, the update rule) is applied by the Team Service when it takes an offer; the rules above hold whatever the service says. Looking at requests pins nobody. The source sees the person, organization, device, security code and the External mark, and approves as a confirmed action: the device is pinned, and an **approval** is signed by the source's origin device, naming the recipient device, the catalog's hash and the share's terms. When the Team Service can't be told, the grant is ended again and the person sees "Not approved".

**A share's settings.** Each has a stricter and a looser value. The app's page may choose the stricter one by itself; the looser one is a confirmed action.

| Setting | Stricter | Looser |
| --- | --- | --- |
| `approvals`: who decides a teammate's call that needs approval | `host` (default): the person at the host, in the host's GateRook, with the requester named | `recipient`: the host's GateRook runs the offered tools without asking its person, and the recipient's GateRook asks its own. Refused for a production endpoint. A tool whose changed definition the host hasn't reviewed is left out, and on a read-only endpoint the host's modes stay |
| `access`: when approved people connect | `ask` (default in production): each use waits until the host opens access for an hour, eight hours or until closed | `anytime` (default elsewhere) |
| `updates`: tools turned on after the share was made | `confirm` (default and the only value in production): they wait until the host shares them | `auto` (default elsewhere): they join by themselves, reads as on the host and everything else with approval |

With `host` approvals, the mode of a teammate's call is the stricter of the endpoint's own mode of the tool and the share's ceiling (Off, then Approval, then Read only, then Bypass); production never gives Bypass; a temporary Bypass the host set for its own agents counts as Approval for teammates; and Read only is given to a tool the host runs in Bypass only when the tool allows that mode and annotations declared by a plugin or an MCP server were confirmed. Policy denials, limits, masking and the audit apply whoever approves. Leaving approvals to the recipient means the host isn't asked: until the recipient's side is built, nobody is asked, which the prompt says ("all without your approval").

**Confirmed actions.** Six actions give access or widen it, and only the desktop app's main process can run them:

| Action | What the person confirms |
| --- | --- |
| `approve-request` | Sharing with this person: the share's terms, their address and device |
| `open-window` | Letting a person use an "ask before each use" share now, for an hour, eight hours or until closed |
| `resume-share` | Resuming a paused share, with the number of people and the terms |
| `share-settings` | A looser setting of a share |
| `share-new-tools` | Sharing the tools turned on since the share was made, by name |
| `accept-proxy` | This computer becoming a proxy of an organization |

Main asks the core what the action will do (`POST /internal/teams/actions/description`) and gets the text of the prompt with a digest of the action and of the facts the text was made from: the requester's device and address, the designation's hash, the tools to add. It shows that text in the operating system's verification prompt (Touch ID on macOS when available, otherwise a dialog of the main process), and then sends the action with the digest (`POST /internal/teams/actions`). The core computes the digest again and runs the action only when it is the same: anything that changed meanwhile answers "Changed meanwhile". The page names an action by ids only, never by text; main rebuilds each action from the fields it knows, and the page can't reach `/internal/**`. In a browser without the desktop app these actions are shown disabled, with the reason.

One prompt is open at a time: a second request while one is open is refused, so prompts can't be stacked for the person to answer blindly, and for a few seconds after the person said no the next one is refused too. A prompt is asked for only right after the person did something in the window. Saying no is an answer, not an error: nothing ran. Main waits two minutes for the core, which may ask the Team Service several times for one action; when the core doesn't answer in that time, the page says that nobody can tell whether the action was done, and reads what is shared again.

Everything that narrows is the page's: denying a request, pausing a share, revoking a share or a grant, closing access, choosing a stricter setting.

**What waits for the person** is one list (`GET /api/teams/inbox`): requests for a share, people asking to use an "ask before each use" share now, invitations to organizations, people asking to join an organization the person administers, and admins asking this computer to be a proxy. Its count, shown beside Teams in the sidebar, takes in only what the person can act on. It reads at most 20 organizations and is kept for 15 seconds.

**Proxies.** Admins can make members' GateRook apps proxies of the organization, so its apps form a distributed network rather than point-to-point links. A **relay** carries the GSP/1 sessions of two members who can't reach each other directly; it holds no key and sees only ciphertext and its size, and a relayed handshake binds the relay's device id in place of the per-leg DTLS fingerprints. A **serving proxy** serves shares that opt in when their source is offline or out of reach, from a copy sealed for the proxy device (never production unless policy allows), with the same allowlist, ceilings and approvals; a change through a proxy waits for the source's approval by default. An admin's `proxy-designation` statement names the member by the identity provider's account key, the roles and the time it ends (a year at most); it names a person, not a device. The member accepts on the computer that should take the role, as a confirmed action: that computer checks the admin's device certificate against the identity provider's keys (a certificate up to a year old). Who asks is the one thing it can check by itself: the organization's name and who administers it are the Team Service's word. So the prompt names the admin by the address their identity provider vouches for, says when they are outside the person's own organization, and a request from an account with no such address isn't shown at all. Its `proxy-acceptance` statement names the designation, the account key and its own device. The acceptance is for the exact designation and the exact admin certificate the person was shown: another designation, or another certificate for the same device key, answers "Changed meanwhile", and nothing is pinned before that comparison. A designation may name one computer of the member; then only that one takes the role. One computer of a member holds the role at a time. The member can stop at any time, an admin can withdraw the role, and a relay stops carrying sessions when its role ends.

**Shares follow the endpoint.** In remote access, a teammate's call is always decided against the endpoint as it is at that moment: removals, stricter modes, changed descriptions and changed settings or secrets apply at once (nothing about credentials travels), and what a teammate lists is computed from the endpoint whenever it is asked for. Deleting a shared endpoint ends its shares and tells the Team Service. The design goes further, and this part isn't built: the host's core watches the shared endpoint, its connections and their secrets; a change becomes a new share version a few seconds later, signed by the host's device, sent over live peer sessions and announced through the Team Service to recipients that are offline. Today a catalog's hash says what it holds, and the share's version number rises only when the host shares more tools. In a copy, rotated secrets, removals, stricter modes and changed addresses that stay in the same reach category (public internet, private network, this computer, SSH tunnel) apply at once; a change of reach category, new recipient-bound items and relaxed transport security wait for the recipient's review. New tools and connections, and looser modes, follow the share's update rule: automatically outside production by default, otherwise after the host shares them as a confirmed action. A loosened mode never passes the share's ceiling for teammates. A tool that was off when the share was made, and is turned on later, is new in the same way.

## 7. Remote access

The recipient's GateRook adds a **peer endpoint** connection: it names the share, the host's account and device and the grant, holds no secret, and its tools come from the host's signed, versioned **remote catalog** (tool names, descriptions, schemas, annotations, the host's classification and mode, the settings a connector shows to every agent). The recipient's modes are Off, Forward (the host's rules decide) and Approval; never Bypass. A changed tool definition goes to Approval until the recipient reviews it. An endpoint that holds peer tools can't be shared onwards, exported or published through the tunnel.

The host's core receives calls through a **peer ingress**, never an HTTP listener, under the principal `TEAM_PEER` (the grant, with the verified person as its label). A session is answered only for a grant this home holds as the source, and its handshake is bound to the recipient device this home pinned. For each message the ingress checks, in this order: the message limit (240 a minute for a grant), then one **gate**, then for a call the grant's budget (60 calls a minute, 4 at once). The gate is a single predicate: the host is signed in; the grant is live, not expired and verifies; its share is active, not expired and was offered by the device key this home has now; for a call of an "ask before each use" share, the host opened access and it hasn't run out; and the shared endpoint exists in the share's environment. Its answer names the reason (`host-signed-out`, `grant-ended`, `window-closed`, `share-unavailable`). The same gate is asked again when an approved call is about to run, and once more immediately before a connector touches its resource (a tool call, an approved call, and `describe_connection`, which reads the resource too), so a call admitted a moment before the host revoked, paused, closed access or signed out doesn't start afterwards; it is told that the person who shared ended, paused or closed access. The gate reads several rows, and allows a call only when no change that takes access away was at work between its first read and its last: every such change announces itself before it writes and when it is committed, and the gate reads again otherwise. A call whose last check ended before a revocation began counts as started before it.

A call then takes the ordinary path against the **restricted endpoint**, the shared endpoint cut down to the offered tools in their effective modes (section 6): schema, classification, policy, audit, approvals and masking. A teammate's GateRook and the host speak the current MCP revision between themselves, whichever revisions the endpoint speaks to its own clients, and only `server/discover`, `tools/list` and `tools/call`: no resources, prompts, subscriptions or tasks. Of the gateway's own tools a teammate gets the ones that find and run the share's tools and report their own approvals, never connection import or approval cards. `server/discover` tells a teammate the current revision only. What a teammate declares about its client gives it nothing. A call that would resolve to a peer tool of the host itself is refused: grants don't chain.

Approvals of a teammate's calls are the host's unless the share leaves them to the recipient; the host's approval names the requester, at most 10 wait for one grant, and every ending below rejects the ones that wait. The **remote catalog** is exactly what `tools/list` answers a teammate, whole or not at all, with the share's title, environment and version; its hash is the SHA-256 of the bytes the host sends, the approval names that hash, and each catalog comes with a statement of the share, version and hash signed by the host's device.

The host can pause a share, close access it opened, and revoke a share or one person's grant; signing out stops all remote access at once.

## 8. Copies

A package wraps the endpoint-share payload unchanged, with the share, source, grant, terms and trust hints, and is signed by the source's device. It travels only over a peer session, never through the Team Service, and is reviewed and imported inside the core: everything the share import refuses or turns into Setup required stays so; secret-store references and free-form driver options are refused; "this computer's own credentials" (cloud CLI sign-ins, kubeconfig contexts) become items the recipient sets up. The endpoint and connections a package creates are **shared objects** of the grant: settings hidden by default, no edits except recipient-bound items and trust decisions, modes only stricter, no export, backup, duplicate or onward sharing. Their secrets are wrapped by a **grant key** kept beside the master keyset and never backed up, so wiping a grant destroys its key.

## 9. Revocation and leases

A revocation is signed and goes by every path at once: through the Team Service and over a live peer session. Remote access ends at the host before the next frame.

On the host, every ending does three things in this order: the grant's state changes and the approvals that wait for it are rejected in one transaction; once that is committed its sessions are closed (never inside the transaction: a session closes over its link, and one closed before the ending is visible could come back in between); and the Team Service is told, which may fail without undoing the first two. A revocation names its grants, or all of the share's. What ends a grant: revoking it or its share, deleting the shared endpoint, and signing in to this home as another account. A grant or a share past its expiry lets nothing run, with no step needed. What stops a grant without ending it: pausing the share, closing access, signing out, and the Team Service ending this home's session; each rejects the approvals that wait and closes the sessions, and access comes back only by a confirmed action or by signing in again as the same account. A copy is wiped when the recipient's GateRook receives the revocation; each copy grant also has a **lease** (7 days by default, at most 3 for production) that only the source's origin device renews, so a recipient who stays offline, or a Team Service that withholds a revocation, loses access when the lease ends. Trusted time is the later of the system clock, the last verified signed time and a monotonic count since start, so turning the clock back doesn't extend a lease. A recipient answers with a signed receipt. Revoking a copy offers rotation, because a copy someone extracted can't be recalled.

## 10. Peer transport (GSP/1)

Peer sessions run over WebRTC data channels in a sandboxed, hidden renderer that carries ciphertext only; the core holds every key. The Team Service relays signaling and issues short-lived TURN credentials; the TURN relay refuses private, loopback, link-local and metadata addresses.

GSP/1 is a three-message handshake (`hello`, `reply`, `finish`) that authenticates both device keys over a fresh **X-Wing** exchange (X25519 with ML-KEM-768), binds the DTLS fingerprints of the data channel and the rendezvous, and derives session keys with HKDF-SHA256. Frames are AES-256-GCM with a 64-bit sequence number in a clear header (type, sequence, length), the nonce derived from the sequence; out-of-order, replayed or oversized frames end the session. The initiator rekeys every 2^20 frames or 60 minutes, one rekey at a time, and messages that arrive while one is pending are held (64 at most). A frame that doesn't verify, a malformed message or an unknown type ends the session; nothing is skipped. A broken transfer starts again with new keys.

A host answers at most 4 sessions for a grant and 64 in all, and relays at most 32; a session carries at most 8 requests at once, with requests up to about 1 MiB and answers up to 8 MiB. A handshake that doesn't finish in 30 seconds is dropped, and a session ends after 15 minutes without a message or 8 hours in all. A relay ends when either side closes, after 1 GiB, or when this home's relay role ends.

## 11. Signed statements and cryptography

Statements are compact JWS with ES256 only, a protected header of exactly `alg`, `kid` (the device id) and `typ` (`gaterook-<type>+jws`), and a payload in JCS (RFC 8785) form with integers only, checked to be canonical. Types: offer, access request, approval, catalog, package, lease, revocation, receipt, window, device revocation, member removal, proxy designation, proxy acceptance. Every payload carries `v`, `id`, `type`, `iat`, the organization (`org`) and, when it concerns one team, `team`. JSON is parsed strictly: duplicate members, unknown members, depth over 32, text that isn't valid UTF-8, integers beyond the range every implementation holds exactly (2^53) and oversized documents are refused. Handshake messages, JWS headers and DPoP proofs must be in canonical form as well, so one statement has one encoding and one hash. ES256 signatures are accepted in low-s form only. X-Wing refuses a low-order X25519 share. Addresses are compared after normalization, which refuses what two programs could read differently: spaces, control and invisible formatting characters, more than one `@`, and the two letters (ß and the final sigma) that the older and the current rules for international domain names turn into different names.

## 12. Configuration

| Property | Meaning |
| --- | --- |
| `gateway.teams.url` | The Team Service (default `https://teams.gaterook.com`) |
| `gateway.teams.google.client-id`, `gateway.teams.google.client-secret` | GateRook's Google desktop client. The client id is built in; Google requires the secret at its token endpoint even for desktop apps and calls it not confidential there, but a build supplies it rather than the source: the Maven build reads the environment variable `GATEROOK_TEAMS_GOOGLE_CLIENT_SECRET`. Without it, Google sign-in isn't offered, while Google certificates of teammates still verify. Run the tests without the variable: they expect a build that doesn't offer Google |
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
| `POST /api/teams/sign-out` `{removeDevice}` | Signs out; with `removeDevice`, ends what this computer shares and tells the service the device is gone first |
| `GET` / `POST /api/orgs`, `GET` / `PATCH` / `DELETE /api/orgs/{org}` | Companies and groups (`PATCH` with `If-Match`) |
| `POST /api/orgs/{org}/sources`, `DELETE /api/orgs/{org}/sources/{source}` | A company's domains and tenants |
| `POST /api/orgs/{org}/invitations`, `PATCH` / `DELETE /api/orgs/{org}/members/{account}`, `POST /api/orgs/{org}/leave` | Members and roles |
| `POST` / `GET /api/orgs/{org}/join-requests`, `POST /api/org-join-requests/{id}/decision` | Requests to join a company |
| `GET /api/org-invitations`, `POST /api/org-invitations/{id}/acceptance` / `decline` | The person's invitations |
| `POST /api/orgs/{org}/teams`, `PATCH` / `DELETE /api/orgs/{org}/teams/{team}`, `PUT` / `DELETE /api/orgs/{org}/teams/{team}/members/{account}` | Teams |
| `GET` / `PUT /api/orgs/{org}/policy`, `GET` / `PUT /api/orgs/{org}/teams/{team}/policy`, `GET /api/orgs/{org}/audit` | Policy and the audit log |
| `GET /api/teams/inbox` (`?fresh=true` reads the Team Service again) | What waits for the person: requests, people asking to use a share now, invitations, join requests, proxy requests, the count, and whether everything could be read |
| `GET` / `POST /api/teams/shares`, `GET /api/teams/shares/{share}/requests` | Shares offered from this computer, each with its tools, settings and the tools turned on since; requests as this computer verified them |
| `PATCH /api/teams/shares/{share}` `{approvals, access, updates}` | A stricter setting only (`host`, `ask`, `confirm`); anything looser answers "Confirm in the desktop app" |
| `POST /api/teams/requests/{request}/denial`, `POST /api/teams/shares/{share}/pause`, `POST /api/teams/shares/{share}/revocation`, `POST /api/teams/grants/{grant}/revocation` | Deny, pause, revoke |
| `DELETE /api/teams/grants/{grant}/window`, `GET /api/teams/window-requests` | Closing access of an "ask before each use" share, or declining a request to use it now; the people waiting |
| `POST /internal/teams/actions/description` `{kind, share, request, org, approvals, access, updates, grant, duration}` | Electron main only: what a confirmed action will do, as `{text, confirmed}` |
| `POST /internal/teams/actions` `{action, confirmed}` | Electron main only, after the person verified themself: runs the action when `confirmed` still matches |
| `GET /api/orgs/{org}/proxies`, `PUT` / `DELETE /api/orgs/{org}/proxies/{account}` | An organization's proxies; admins designate and withdraw |
| `GET /api/teams/proxy-roles`, `POST /api/teams/proxy-roles/{org}/stop`, `GET /api/teams/relays` | This computer's roles and the sessions it relays |
| `GET /api/teams/devices` | The account's devices |

An organization has up to 5 members unless support raised its limit; inviting past it answers "Member limit reached" with the support address.

A sign-in's progress arrives as `team.sign-in` events on `/api/events`, and a teammate asking the host to open access as `team.window-request`.
