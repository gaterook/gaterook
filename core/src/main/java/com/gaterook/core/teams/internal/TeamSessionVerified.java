package com.gaterook.core.teams.internal;

/**
 * The identity provider vouched again for a session the Team Service had restricted (docs/teams.md §5): what the
 * restriction refused meanwhile, such as the realtime channel, may be asked again now rather than at its next try.
 */
public record TeamSessionVerified() {}
