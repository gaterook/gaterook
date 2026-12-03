package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.internal.persistence.TrackerConnectionRepository;
import com.gaterook.core.secrets.SecretOwner;
import com.gaterook.core.secrets.SecretOwners;
import java.util.List;
import java.util.Optional;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * What Secrets shows for an issue tracker's token ({@code secret.owner_kind = 'tracker'}, owner = the tracker
 * connection): its name, and that Development › Tasks uses it. Nothing tests it before Replace here (the connection's
 * own Replace does, against the tracker) and no tracker issues a new token through GateRook. The tokens of a sign-in
 * in the browser (field {@code sign-in}) are renewed by GateRook itself; a new one comes from signing in again.
 */
@Component
class TrackerSecretOwners implements SecretOwners {

  private final TrackerConnectionRepository connections;
  private final TransactionTemplate readTx;

  TrackerSecretOwners(TrackerConnectionRepository connections, PlatformTransactionManager transactions) {
    this.connections = connections;
    this.readTx = new TransactionTemplate(transactions);
    this.readTx.setReadOnly(true);
  }

  @Override
  public SecretOwner.Kind kind() {
    return SecretOwner.Kind.TRACKER;
  }

  @Override
  public Optional<Owner> describe(String ownerId) {
    return readTx.execute(s -> connections.findById(ownerId)
        .map(c -> new Owner(c.getName(), null, List.of("Development › Tasks"))));
  }

  @Override
  public Optional<String> rotateUnavailable(String ownerId, String field) {
    if (SignInTokens.FIELD.equals(field)) {
      return Optional.of("GateRook renews this sign-in itself. For a new one, sign in again on the ticket system "
          + "connection in Development › Tasks.");
    }
    return Optional.of("Jira and GitHub issue tokens are made in the ticket system's own account settings. Create a new "
        + "one there and replace it here.");
  }
}
