package com.gaterook.core.endpoints;

import java.util.Optional;

/** The current endpoint view authorized by a remote teammate's grant. */
public interface TeammateEndpoints {
  Optional<EndpointSnapshot> forGrant(String grantId);
}
