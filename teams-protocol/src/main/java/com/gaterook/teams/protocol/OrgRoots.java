package com.gaterook.teams.protocol;

import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;

/**
 * Who administers an organization, from its root entries alone (docs/teams.md §11): the genesis and every
 * {@code root.change}, which the Team Service shows to the people an organization invited before they join. Those
 * people can't read the rest of the log yet, so the entries don't follow each other and the rules about members
 * can't be checked. What can be checked is what matters here: the genesis is the one the organization's id is
 * derived from, and every later change of the root set was signed by enough signers of the root set before it. So
 * nobody but the organization's own root signers made the set this gives.
 *
 * <p>This is for showing who administers an organization at first contact. A member replays the whole log
 * ({@link OrgLog}), which checks everything.
 */
public final class OrgRoots {

  /**
   * The root set the root entries give.
   *
   * @param genesis the hash of entry 0: what a first contact pins
   * @param signers the root signers now, by id
   * @param k       how many of them change the set
   * @param seq     the position of the last root entry
   */
  public record RootSet(String org, String genesis, String kind, String name, Map<String, OrgState.Signer> signers,
      int k, long seq) {

    public RootSet {
      signers = java.util.Collections.unmodifiableMap(new LinkedHashMap<>(signers));
    }

    /** The company code: what two people compare to know they see the same organization. */
    public String companyCode() {
      return OrgIds.companyCode(genesis);
    }
  }

  private OrgRoots() {}

  /**
   * Replays root entries: the genesis first, then {@code root.change} entries in the order of their positions.
   *
   * @throws ProtocolException when the first isn't a genesis that applies, an entry is no {@code root.change} of
   *                           this organization, its position doesn't rise, or its signers don't make a change of
   *                           the root set before it
   */
  public static RootSet replay(List<OrgEntry> entries) {
    if (entries.isEmpty() || entries.getFirst().seq() != 0) {
      throw new ProtocolException("malformed", "The root entries don't start with a genesis");
    }
    OrgState genesis;
    try {
      genesis = OrgLog.apply(null, entries.getFirst()).state();
    } catch (OrgLog.Refused refused) {
      throw new ProtocolException(refused.rule().wire(), refused.getMessage());
    }
    Map<String, OrgState.Signer> signers = new LinkedHashMap<>(genesis.roots());
    int k = genesis.k();
    long seq = 0;
    Set<String> applied = new HashSet<>();
    for (OrgEntry entry : entries.subList(1, entries.size())) {
      if (entry.seq() <= seq) {
        throw new ProtocolException("broken-chain", "The root entries aren't in the order of their positions");
      }
      OrgOperation.Parsed op = null;
      Set<String> by = new HashSet<>();
      for (String jws : entry.op()) {
        OrgOperation.Signed signed = OrgOperation.parse(jws);
        if (op == null) {
          op = signed.op();
        } else if (!Arrays.equals(op.bytes(), signed.op().bytes())) {
          throw new ProtocolException("bad-signature", "A root entry's signatures are over different operations");
        }
        OrgState.Signer signer = signers.get(signed.signer());
        if (signer == null) {
          throw new ProtocolException("signer-not-allowed", "A root entry is signed by a key outside the root set");
        }
        if (!signed.verifies(signer.key()) || !by.add(signer.id())) {
          throw new ProtocolException("bad-signature", "A signature of a root entry doesn't verify, or is there "
              + "twice");
        }
      }
      if (op == null || !op.op().root() || !genesis.id().equals(op.org())
          || !applied.add(op.id())) {
        throw new ProtocolException("malformed", "A root entry is no root.change of this organization");
      }
      if (by.size() < k) {
        throw new ProtocolException("signer-not-allowed", "A root operation needs " + k + " root signers");
      }
      long at = entry.at().getEpochSecond();
      if (at < op.iat() - OrgLog.CLOCK_SKEW.toSeconds() || at > op.exp() || op.base() > entry.seq() - 1) {
        throw new ProtocolException("expired", "A root entry was appended outside its operation's validity");
      }
      if (op.base() < seq) {
        throw new ProtocolException("overtaken", "The root set changed after this operation was signed.");
      }
      if (op.op() != OrgOperation.Op.ROOT_CHANGE) {
        if (!OrgState.hasRootQuorum(op.op(), by, signers, k, genesis.company(), genesis.creator())) {
          throw new ProtocolException("signer-not-allowed", "These signatures do not authorize this deletion.");
        }
        // A first contact cannot join a deleted organization or use the last signers as current admins.
        throw new ProtocolException("deleted", "This organization has been deleted.");
      }
      for (JsonNode id : op.get("remove")) {
        if (signers.remove(id.stringValue()) == null) {
          throw new ProtocolException("precondition-failed", "A removed signer isn't in the root set");
        }
      }
      for (JsonNode added : op.get("add")) {
        OrgState.Signer signer = OrgLog.rootSigner(added);
        if (signers.put(signer.id(), signer) != null) {
          throw new ProtocolException("precondition-failed", "An added signer is in the root set already");
        }
      }
      long devices = signers.values().stream().filter(s -> !s.recovery()).count();
      k = op.get("k").intValue();
      if (devices < 1 || signers.size() - devices > 1 || k < 1 || k > signers.size()) {
        throw new ProtocolException("precondition-failed", "A root.change leaves no root set the rules allow");
      }
      seq = entry.seq();
    }
    return new RootSet(genesis.id(), genesis.genesis(), genesis.kind(), genesis.name(), signers, k, seq);
  }
}
