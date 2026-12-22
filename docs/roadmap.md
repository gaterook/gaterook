# GateRook roadmap

This roadmap covers November 2026 through December 2027. The dates are planning windows. Release dates will depend on testing, audit findings and maintainer capacity.

## November 2026–March 2027

Design peer-to-peer connection sharing for teams. Today, a user can export selected connections in a passphrase-encrypted endpoint file and the recipient can review the import. The proposed team workflow adds authenticated devices and lets the owner grant a named recipient access to a specific connection for a limited time. An initial prototype will share connection settings and let the recipient supply credentials locally. [Current endpoint sharing](https://github.com/gaterook/gaterook/blob/v2.1.1/docs/development.md#endpoint-sharing)

Define the scope of a full security assessment covering desktop and core processes, the credential vault, MCP and OAuth access, connectors and plugins, and the update path. Use the existing security claims and tests to identify gaps, including where a connection can fall back to plaintext or skip peer verification. [Security model](https://github.com/gaterook/gaterook/blob/v2.1.1/docs/security.md) · [Security claims and verification](https://github.com/gaterook/gaterook/blob/v2.1.1/docs/ARCHITECTURE.md#9-security-invariants-and-verification)

## April–August 2027

Test team sharing between two devices, including wrong recipients, modified packages, expired grants and revocation. For access that the owner must be able to withdraw, keep the upstream credential on the owner's device and check the grant on each use. Any separately authorized credential transfer must go directly between authenticated devices. Before releasing or using a shared credential, verify the issuer's signature over the exact contents and confirm the recipient, scope, version, expiry and revocation status. Stop if the grant cannot be confirmed. GateRook servers must never store shared secrets or encrypted copies of them. A credential already delivered to a recipient may need rotation at its source.

Shortlist new integrations using requests from users, gaps in the [current connector catalog](https://github.com/gaterook/gaterook/blob/v2.1.1/README.md#connect-your-stack) and the availability of a reproducible test environment. Give priority to operations that can run with read-only credentials and have clear resource limits. A connector that can change service state also needs exact-action approval and audit coverage before release.

## September–December 2027

Aim to complete security testing and arrange an independent audit of a named revision and its documented scope, including team sharing if ready. Track findings through fixes and retesting, then publish the tested revision, scope, exclusions and remaining limitations after coordinated disclosure. Expand team sharing and release the highest-priority integration that passes its security and compatibility checks. Unresolved findings affecting credential transfer take priority over rollout.

A hosted credential vault, anonymous connection-sharing links and automatic transfer of client grants are outside this roadmap. Teams remain responsible for upstream service permissions and for rotating upstream credentials when access changes.
