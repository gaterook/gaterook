package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.teams.protocol.OrgOperation.Op;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * Property tests of the replay (docs/teams.md §6): random histories of valid and invalid operations, some signed
 * together at one head and appended in a random order as a service may, and after every entry the state is one the
 * rules allow; a refused entry leaves the state as it was; a replay from the genesis, and from any prefix on, gives
 * the state the appends gave, with nothing but the entries; every signer of an entry that applied was a key the log
 * named before it; and an entry whose bytes were changed never applies. Seeds are fixed, so a failure repeats.
 */
class OrgLogPropertyTest {

  private static final Op[] OPS = {Op.ROOT_CHANGE, Op.ORG_UPDATE, Op.SOURCE_ADD, Op.SOURCE_REMOVE, Op.POLICY_SET,
      Op.MEMBER_INVITE, Op.MEMBER_UNINVITE, Op.MEMBER_ADD, Op.MEMBER_REMOVE, Op.MEMBER_DEVICE, Op.TEAM_CREATE,
      Op.TEAM_UPDATE,
      Op.TEAM_DELETE, Op.TEAM_ADD, Op.TEAM_REMOVE, Op.HOST_DESIGNATE, Op.HOST_ACCEPT, Op.HOST_END,
      Op.DEVICE_REMOVE};
  private static final String[] TEAMS = {"tm_platform_01", "tm_data_team_02", "tm_mobile_t_03"};
  private static final String[] DOMAINS = {"acme.com", "acme.io", "other.com"};

  @Test
  void randomHistoriesKeepEveryStateWithinTheRules() {
    Map<Op, int[]> outcomes = new java.util.EnumMap<>(Op.class);
    int applied = 0;
    for (long seed = 1; seed <= 40; seed++) {
      applied += history(seed, 90, outcomes);
    }
    // The generator reaches deep states, not only refusals: every operation applied and was refused.
    assertThat(applied).isGreaterThan(40 * 25);
    for (Op op : OPS) {
      assertThat(outcomes.get(op)).as("%s applied and refused", op.wire()).satisfies(n -> {
        assertThat(n[0]).isPositive();
        assertThat(n[1]).isPositive();
      });
    }
  }

  private int history(long seed, int steps, Map<Op, int[]> outcomes) {
    Random r = new Random(seed);
    OrgWorld w = OrgWorld.seeded(seed);
    List<OrgWorld.Person> people = new ArrayList<>();
    for (int i = 0; i < 5; i++) {
      people.add(w.person("p" + i, DOMAINS[i % 2 == 0 ? 0 : (i == 3 ? 2 : 1)]));
    }
    Map<String, OrgSigner> signers = new LinkedHashMap<>();
    for (OrgWorld.Person p : people) {
      for (DeviceKey d : p.devices()) {
        signers.put(d.id(), OrgSigner.of(d));
      }
    }
    OrgSigner recovery = OrgRecovery.signer(OrgRecovery.newCode(w.random));
    signers.put(recovery.id(), recovery);
    w.append(w.genesis(people.getFirst(), "company", recovery));
    int applied = 1;
    List<OrgState> states = new ArrayList<>(List.of(w.state));
    if (seed % 2 == 0) {
      // Every other history starts as a company that took somebody of another domain in and made them an admin:
      // the only way to a second source, which random steps seldom find by themselves.
      OrgWorld.Person creator = people.getFirst();
      OrgWorld.Person other = people.get(1);
      List<String> invitation = w.op(Op.MEMBER_INVITE, w.invite(other.address(), true, null, Duration.ofDays(7)),
          creator.signer());
      for (List<String> jws : List.of(
          w.op(Op.ORG_UPDATE, w.fields().put("allowExternal", true), creator.signer()), invitation)) {
        w.append(jws);
        states.add(w.state);
      }
      w.append(w.op(Op.MEMBER_ADD, w.add(other, "invite", OrgWorld.opId(invitation), true), creator.signer()));
      states.add(w.state);
      w.append(w.op(Op.ROOT_CHANGE, w.rootChange(List.of(other.rootEntry(0)), List.of(), 1), creator.signer()));
      states.add(w.state);
      applied += 4;
    }

    for (int step = 0; step < steps && !w.state.deleted(); step++) {
      w.later(r.nextInt(10) == 0 ? Duration.ofDays(1 + r.nextInt(5)) : Duration.ofMinutes(r.nextInt(90)));
      int batch = r.nextInt(5) == 0 ? 2 + r.nextInt(3) : 1;
      List<List<String>> ops = new ArrayList<>();
      for (int i = 0; i < batch; i++) {
        List<String> jws = randomOperation(r, w, people, signers);
        if (jws != null) {
          ops.add(jws);
        }
      }
      Collections.shuffle(ops, r);
      for (List<String> jws : ops) {
        OrgState before = w.state;
        int[] counts = outcomes.computeIfAbsent(OrgOperation.parse(jws.getFirst()).op().op(), k -> new int[2]);
        try {
          OrgLog.Step appended = w.append(jws);
          counts[0]++;
          applied++;
          states.add(w.state);
          checkSignersWereNamed(before, appended.applied());
          checkInvariants(w);
          checkTamperedNeverApplies(r, w, before);
        } catch (OrgLog.Refused refused) {
          counts[1]++;
          assertThat(w.state).isSameAs(before);
        }
      }
    }

    OrgLog.Result replay = OrgLog.replay(w.entries);
    assertThat(replay.valid()).as("seed %d", seed).isTrue();
    assertThat(replay.state()).as("seed %d", seed).isEqualTo(w.state);
    int cut = r.nextInt(w.entries.size());
    OrgLog.Result prefix = OrgLog.replay(w.entries.subList(0, cut + 1));
    assertThat(prefix.state()).isEqualTo(states.get(cut));
    assertThat(OrgLog.extend(prefix.state(), w.entries.subList(cut + 1, w.entries.size())).state())
        .isEqualTo(w.state);
    // A state kept as its JSON reads back as itself, and the log extends from it as from the state.
    for (int i = 0; i < states.size(); i += 5) {
      OrgState read = OrgState.fromJson(TeamsJson.MAPPER.readTree(Jcs.text(states.get(i).toJson())));
      assertThat(read).as("seed %d, state %d", seed, i).isEqualTo(states.get(i));
      assertThat(OrgLog.extend(read, w.entries.subList(i + 1, w.entries.size())).state())
          .as("seed %d, from state %d", seed, i).isEqualTo(w.state);
    }
    return applied;
  }

  /** Every signer of an entry that applied was a root signer or a device the log named, for the account it gives. */
  private static void checkSignersWereNamed(OrgState before, OrgLog.Applied applied) {
    for (OrgLog.SignedBy by : applied.by()) {
      OrgState.Signer root = before.roots().get(by.id());
      if (root != null && root.recovery()) {
        assertThat(by.account()).isNull();
        assertThat(applied.op().op().root()).as("a recovery key signs root operations only").isTrue();
        continue;
      }
      assertThat(before.attested(by.id(), before.headAt())).as("a signer is a key the log named").isPresent();
      assertThat(before.attested(by.id(), before.headAt()).orElseThrow().account()).isEqualTo(by.account());
      assertThat(before.devices(by.account(), before.headAt())).containsKey(by.id());
    }
  }

  /** What every state that a log reaches satisfies, whatever operations reached it. */
  private static void checkInvariants(OrgWorld w) {
    OrgState s = w.state;
    assertThat(s.seq()).isEqualTo(w.entries.size() - 1);
    assertThat(s.head()).isEqualTo(w.entries.getLast().hash());
    if (s.deleted()) {
      assertThat(s.members()).isEmpty();
      assertThat(s.teams()).isEmpty();
      assertThat(s.hosts()).isEmpty();
      return;
    }
    long devices = s.roots().values().stream().filter(x -> !x.recovery()).count();
    assertThat(devices).as("an admin device remains").isGreaterThanOrEqualTo(1);
    assertThat(s.roots().size() - devices).as("at most one recovery key").isLessThanOrEqualTo(1);
    assertThat(s.k()).isBetween(1, s.roots().size());
    for (OrgState.Signer root : s.roots().values()) {
      if (!root.recovery()) {
        assertThat(s.members()).as("an admin is a member").containsKey(root.account().key());
      }
    }
    assertThat(s.sources()).as("a company keeps a source").isNotEmpty();
    for (OrgState.Team t : s.teams().values()) {
      assertThat(s.teamIdUsed(t.id())).isTrue();
      for (var m : t.members().entrySet()) {
        assertThat(s.members()).as("a team member is a member").containsKey(m.getKey());
        assertThat(m.getValue()).isIn("member", "admin");
      }
    }
    // A device id is named for one account, whichever way the log names it.
    Map<String, String> named = new HashMap<>();
    for (OrgState.Signer root : s.roots().values()) {
      if (!root.recovery()) {
        named.put(root.id(), root.account().key());
      }
    }
    for (OrgState.Member m : s.members().values()) {
      assertThat(m.device()).isEqualTo(EcKeys.thumbprint(m.key()));
      if (s.removed(m.device())) {
        // Taken out: the record still names it, and nothing attests it.
        continue;
      }
      assertThat(named.merge(m.device(), m.account().key(), (a, b) -> a.equals(b) ? a : "two accounts"))
          .as("the computer a member was admitted from is theirs alone").isEqualTo(m.account().key());
    }
    for (String gone : s.removedDevices()) {
      assertThat(s.attested(gone, s.headAt())).as("a removed computer signs for nobody").isEmpty();
      assertThat(s.roots()).as("a removed computer is no root signer").doesNotContainKey(gone);
      assertThat(s.hosts().values()).as("a removed computer holds no host role")
          .noneMatch(role -> role.device().equals(gone));
    }
    Set<String> holders = new HashSet<>();
    for (OrgState.HostRole role : s.hosts().values()) {
      assertThat(s.members()).as("a host is a member").containsKey(role.account());
      if (role.team() != null) {
        assertThat(s.teams()).as("a team's host role has its team").containsKey(role.team());
        assertThat(s.teamRole(role.team(), role.account())).as("a team's host is in the team").isNotNull();
      }
      assertThat(role.device()).isEqualTo(EcKeys.thumbprint(role.key()));
      assertThat(named.merge(role.device(), role.account(), (a, b) -> a.equals(b) ? a : "two accounts"))
          .as("a designated computer is its account's alone").isEqualTo(role.account());
      if (role.accepted()) {
        assertThat(role.holder()).as("the computer the designation names holds the role").isEqualTo(role.device());
        assertThat(holders.add(role.holder())).isTrue();
      } else {
        assertThat(role.holder()).isNull();
      }
    }
    named.forEach((device, account) -> {
      assertThat(s.attested(device, s.headAt())).map(OrgState.Attested::account).contains(account);
      assertThat(s.devices(account, s.headAt())).containsKey(device);
    });
    for (String account : s.members().keySet()) {
      assertThat(named.keySet()).containsAll(s.devices(account, s.headAt()).keySet());
    }
    for (OrgState.Invitation inv : s.invitations().values()) {
      assertThat(inv.until()).as("an open invitation hasn't ended").isAfter(s.headAt());
    }
    Set<String> ids = new HashSet<>();
    for (OrgEntry e : w.entries) {
      assertThat(ids.add(OrgOperation.parse(e.op().getFirst()).op().id())).as("an operation applies once").isTrue();
    }
  }

  /**
   * Whether a member.add calls the person external: as their certificate has it against the company's sources, and
   * now and then the other way, which never applies.
   */
  private static boolean external(Random r, OrgState s, OrgWorld.Person p, boolean sensible) {
    boolean own = s.sources().contains(new OrgState.Source("google", p.organization()));
    return sensible || r.nextInt(5) != 0 ? !own : own;
  }

  /** The last entry with one byte of one of its JWS changed never applies after the state before it. */
  private static void checkTamperedNeverApplies(Random r, OrgWorld w, OrgState before) {
    OrgEntry last = w.entries.getLast();
    List<String> op = new ArrayList<>(last.op());
    int which = r.nextInt(op.size());
    char[] chars = op.get(which).toCharArray();
    int at = r.nextInt(chars.length);
    char c = chars[at];
    chars[at] = c == '.' ? 'A' : (c == 'A' ? 'B' : 'A');
    op.set(which, new String(chars));
    OrgEntry tampered = new OrgEntry(last.seq(), last.prev(), last.at(), op);
    try {
      OrgLog.apply(before, tampered);
      throw new AssertionError("A changed entry applied");
    } catch (OrgLog.Refused expected) {
      // A changed organization id that still has an id's form is refused before the signatures are checked, and a
      // changed signer id names a key the log doesn't know.
      assertThat(expected.rule()).isIn(OrgLog.Rule.MALFORMED, OrgLog.Rule.SIGNATURE, OrgLog.Rule.SIGNER,
          OrgLog.Rule.ORG);
    }
  }

  // --- A random operation ----------------------------------------------------------------------------------------

  private static List<String> randomOperation(Random r, OrgWorld w, List<OrgWorld.Person> people,
      Map<String, OrgSigner> signers) {
    OrgState s = w.state;
    Op op = r.nextInt(300) == 0 ? Op.ORG_DELETE : OPS[r.nextInt(OPS.length)];
    // Mostly what the state makes sensible, sometimes anything: deep states and refusals both.
    List<OrgWorld.Person> members = people.stream().filter(p -> s.member(p.key())).toList();
    List<OrgWorld.Person> others = people.stream().filter(p -> !s.member(p.key())).toList();
    boolean sensible = r.nextInt(4) != 0;
    OrgWorld.Person target = people.get(r.nextInt(people.size()));
    if (sensible) {
      List<OrgWorld.Person> pool = switch (op) {
        case MEMBER_INVITE, MEMBER_ADD -> others;
        default -> members;
      };
      if (!pool.isEmpty()) {
        target = pool.get(r.nextInt(pool.size()));
      }
    }
    String team = sensible && !s.teams().isEmpty() && op != Op.TEAM_CREATE
        ? new ArrayList<>(s.teams().keySet()).get(r.nextInt(s.teams().size())) : TEAMS[r.nextInt(TEAMS.length)];
    ObjectNode f = w.fields();
    switch (op) {
      case ROOT_CHANGE -> {
        List<ObjectNode> add = new ArrayList<>();
        List<String> remove = new ArrayList<>();
        int kind = r.nextInt(4);
        if (kind == 0 || kind == 3) {
          add.add(target.rootEntry(r.nextInt(2)));
        }
        if (kind == 1 || kind == 3) {
          List<String> ids = new ArrayList<>(s.roots().keySet());
          remove.add(ids.get(r.nextInt(ids.size())));
        }
        if (kind == 2 && r.nextBoolean()) {
          OrgSigner fresh = OrgRecovery.signer(OrgRecovery.newCode(w.random));
          signers.put(fresh.id(), fresh);
          add.add(OrgOperation.recoverySigner(fresh.publicKey()));
          s.recovery().ifPresent(old -> remove.add(old.id()));
        }
        f = w.rootChange(add, remove, 1 + r.nextInt(3));
      }
      case ORG_UPDATE -> {
        switch (r.nextInt(3)) {
          case 0 -> f.put("name", "Acme " + r.nextInt(100));
          case 1 -> f.put("allowExternal", r.nextBoolean());
          default -> f.putObject("admission").put("hosts", r.nextBoolean() ? "internal" : "none");
        }
      }
      case ORG_DELETE -> {
        // No fields.
      }
      case SOURCE_ADD, SOURCE_REMOVE -> {
        f.put("provider", "google");
        f.put("domain", DOMAINS[r.nextInt(DOMAINS.length)]);
      }
      case POLICY_SET -> {
        boolean ofTeam = r.nextBoolean() && !s.teams().isEmpty();
        String t = ofTeam ? new ArrayList<>(s.teams().keySet()).get(r.nextInt(s.teams().size())) : null;
        int current = t == null ? s.policyVersion() : s.teams().get(t).policyVersion();
        if (t != null) {
          f.put("team", t);
        }
        f.putObject("policy").put("sharing", r.nextBoolean());
        f.put("version", r.nextInt(5) == 0 ? current + 2 : current + 1);
      }
      case MEMBER_INVITE -> f = w.invite(target.address(), r.nextInt(6) == 0
          ? r.nextBoolean() : !s.sources().contains(new OrgState.Source("google", target.organization())),
          r.nextBoolean() ? team : null, Duration.ofHours(1 + r.nextInt(24 * 10)));
      case MEMBER_UNINVITE -> f.put("invite", s.invitations().isEmpty() || r.nextInt(5) == 0
          ? "C".repeat(43)
          : new ArrayList<>(s.invitations().keySet()).get(r.nextInt(s.invitations().size())));
      case MEMBER_ADD -> {
        int way = r.nextInt(3);
        if (way == 0 || sensible && !s.invitations().isEmpty()) {
          OrgState.Invitation open = s.invitations().isEmpty() ? null
              : new ArrayList<>(s.invitations().values()).get(r.nextInt(s.invitations().size()));
          OrgWorld.Person invited = open == null ? target : people.stream()
              .filter(p -> p.address().equals(open.address())).findFirst().orElse(target);
          f = w.add(invited, r.nextInt(2), "invite", open == null ? "A".repeat(43) : open.id(),
              external(r, s, invited, sensible));
        } else {
          f = w.add(target, r.nextInt(2), way == 1 ? "request" : "offer",
              way == 1 ? "jr_0123456789ab" : "sh_0123456789abcdefgh", external(r, s, target, sensible));
        }
        // Sometimes from a computer that may be somebody else's by the log.
        if (r.nextInt(8) == 0) {
          f.set("device", people.get(r.nextInt(people.size())).deviceEntry(r.nextInt(2)));
        }
      }
      case MEMBER_REMOVE -> f = w.remove(target, r.nextBoolean() ? "left" : "removed");
      case MEMBER_DEVICE -> {
        f = w.computer(target, r.nextInt(2));
        // Sometimes a computer that may be somebody else's by the log.
        if (r.nextInt(8) == 0) {
          f.set("device", people.get(r.nextInt(people.size())).deviceEntry(r.nextInt(2)));
        }
      }
      case TEAM_CREATE, TEAM_UPDATE -> f = w.team(team, "Team " + r.nextInt(100));
      case TEAM_DELETE -> f = w.team(team, null);
      case TEAM_ADD -> f = w.teamMember(team, target, r.nextInt(3) == 0 ? "admin" : "member");
      case TEAM_REMOVE -> f = w.teamMember(team, target, null);
      case HOST_DESIGNATE -> {
        String[][] roles = {{"serve"}, {"relay"}, {"relay", "serve"}};
        f = w.designate(target, r.nextBoolean() ? team : null, r.nextInt(2),
            Duration.ofHours(1 + r.nextInt(24 * 20)), roles[r.nextInt(roles.length)]);
        if (r.nextInt(8) == 0) {
          f.set("device", people.get(r.nextInt(people.size())).deviceEntry(r.nextInt(2)));
        }
      }
      case HOST_ACCEPT -> {
        List<OrgState.HostRole> roles = new ArrayList<>(s.hosts().values());
        String designation = roles.isEmpty() || r.nextInt(6) == 0 ? "BBBBBBBBBBBBBBBBBBBBBB"
            : roles.get(r.nextInt(roles.size())).designation();
        OrgState.HostRole role = s.hosts().values().stream().filter(x -> x.designation().equals(designation))
            .findFirst().orElse(null);
        OrgWorld.Person host = role == null || r.nextInt(5) == 0 ? target
            : people.stream().filter(p -> p.key().equals(role.account())).findFirst().orElseThrow();
        // Usually the computer the designation names, as a GateRook does.
        f = w.accept(designation, role != null && r.nextInt(4) != 0 ? role.device()
            : host.devices().get(r.nextInt(2)).id());
        if (r.nextInt(5) != 0) {
          return sign(w, op, f, List.of(signers.get(f.get("device").stringValue())));
        }
      }
      case HOST_END -> f = w.account(target);
      case DEVICE_REMOVE -> {
        f = w.account(target);
        // Usually one of the member's own computers; sometimes somebody else's.
        OrgWorld.Person whose = r.nextInt(8) == 0 ? people.get(r.nextInt(people.size())) : target;
        f.put("device", whose.devices().get(r.nextInt(2)).id());
      }
      default -> throw new IllegalStateException();
    }
    return sign(w, op, f, chooseSigners(r, op, s, target, signers, sensible));
  }

  private static List<OrgSigner> chooseSigners(Random r, Op op, OrgState s, OrgWorld.Person target,
      Map<String, OrgSigner> signers, boolean sensible) {
    List<String> roots = new ArrayList<>(s.roots().keySet());
    List<String> devices = roots.stream().filter(OrgOperation::isDeviceId).toList();
    List<String> all = new ArrayList<>(signers.keySet());
    if (op.root()) {
      List<String> pool = new ArrayList<>(roots);
      if (r.nextInt(5) == 0) {
        pool.add(all.get(r.nextInt(all.size())));
      }
      Collections.shuffle(pool, r);
      int n = Math.min(pool.size(), sensible ? Math.max(s.k(), 1 + r.nextInt(3)) : 1 + r.nextInt(3));
      Set<String> chosen = new HashSet<>(pool.subList(0, n));
      return chosen.stream().map(signers::get).toList();
    }
    boolean own = op == Op.MEMBER_REMOVE || op == Op.TEAM_REMOVE || op == Op.HOST_END || op == Op.DEVICE_REMOVE;
    int pick = r.nextInt(10);
    if (pick < (own ? 4 : 7)) {
      List<String> pool = sensible ? devices : roots;
      return List.of(signers.get(pool.get(r.nextInt(pool.size()))));
    }
    if (pick < 9) {
      return List.of(OrgSigner.of(target.devices().get(r.nextInt(2))));
    }
    return List.of(signers.get(all.get(r.nextInt(all.size()))));
  }

  private static List<String> sign(OrgWorld w, Op op, ObjectNode f, List<OrgSigner> by) {
    ObjectNode payload;
    try {
      payload = OrgOperation.payload(op, w.state.id(), w.state.seq(), w.now, f, w.random);
    } catch (ProtocolException e) {
      return null;
    }
    List<String> out = new ArrayList<>();
    for (OrgSigner s : by) {
      out.add(OrgOperation.sign(s, payload));
    }
    return out;
  }

  @Test
  void everyOrderOfOperationsSignedAtOneHeadEndsInAStateTheRulesAllow() {
    for (long seed = 100; seed < 110; seed++) {
      Random r = new Random(seed);
      OrgWorld w = OrgWorld.seeded(seed);
      OrgWorld.Person admin = w.person("admin", "acme.com");
      OrgWorld.Person member = w.person("member", "acme.com");
      w.append(w.genesis(admin, "company", null));
      w.admit(admin, member);
      w.append(w.op(Op.TEAM_CREATE, w.team(TEAMS[0], "Platform"), admin.signer()));
      w.append(w.op(Op.TEAM_ADD, w.teamMember(TEAMS[0], member, "member"), admin.signer()));
      // Racing operations, all signed against this head: a removal, a designation, an acceptance of nothing yet,
      // the member leaving the team, and making the member an admin.
      List<List<String>> racing = new ArrayList<>();
      List<String> designation = w.op(Op.HOST_DESIGNATE, w.designate(member, TEAMS[0], 0, Duration.ofDays(30),
          "serve"), admin.signer());
      racing.add(designation);
      racing.add(w.op(Op.HOST_ACCEPT, w.accept(OrgWorld.opId(designation), member.device().id()), member.signer()));
      racing.add(w.op(Op.MEMBER_REMOVE, w.remove(member, "removed"), admin.signer()));
      racing.add(w.op(Op.TEAM_REMOVE, w.teamMember(TEAMS[0], member, null), member.signer()));
      racing.add(w.op(Op.ROOT_CHANGE, w.rootChange(List.of(member.rootEntry(0)), List.of(), 1), admin.signer()));
      Collections.shuffle(racing, r);
      Map<String, Boolean> outcome = new HashMap<>();
      for (List<String> jws : racing) {
        try {
          w.append(jws);
          outcome.put(OrgWorld.opId(jws), true);
        } catch (OrgLog.Refused refused) {
          outcome.put(OrgWorld.opId(jws), false);
        }
        checkInvariants(w);
      }
      // Whatever the order: an admin was never removed, a removed member holds no role, and a host is in its team.
      OrgState s = w.state;
      if (s.admin(member.key())) {
        assertThat(s.member(member.key())).isTrue();
      }
      if (!s.member(member.key())) {
        assertThat(s.hosts()).isEmpty();
        assertThat(s.teams().get(TEAMS[0]).members()).doesNotContainKey(member.key());
      }
      s.serving(member.key(), w.now).ifPresent(role ->
          assertThat(s.teamRole(TEAMS[0], member.key())).isNotNull());
      assertThat(outcome).hasSize(racing.size());
    }
  }

  @Test
  void anEntrySignedForOneOrganizationNeverAppliesToAnother() {
    OrgWorld a = OrgWorld.seeded(7);
    OrgWorld b = OrgWorld.seeded(8);
    OrgWorld.Person alex = a.person("alex", "acme.com");
    a.append(a.genesis(alex, "company", null));
    b.append(b.genesis(alex, "company", null));
    List<String> op = a.op(Op.TEAM_CREATE, a.team(TEAMS[0], "Platform"), alex.signer());
    assertThat(b.refused(op).rule()).isEqualTo(OrgLog.Rule.ORG);
  }
}
