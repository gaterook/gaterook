/**
 * Teams module (docs/teams.md): signing in to team features with Google Workspace or Microsoft Entra, the
 * device key of this home and its identity-bound certificates, the pins of other devices, and the Team Service
 * client. Remote access through a host (Mode R) and copies (Mode C) build on it. Cryptography and wire formats come
 * from the {@code teams-protocol} library; nothing here trusts the Team Service for a key, an identity or an approval.
 *
 * <p>Allowed dependencies are those of the architecture's module table; the public API is this package, every
 * subpackage is internal.
 */
@ApplicationModule(displayName = "Teams", allowedDependencies = {"platform", "secrets", "policy", "endpoints", "mcp",
    "connectors", "connections"})
package com.gaterook.core.teams;

import org.springframework.modulith.ApplicationModule;
