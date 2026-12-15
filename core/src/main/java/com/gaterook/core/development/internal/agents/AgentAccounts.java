package com.gaterook.core.development.internal.agents;

import com.gaterook.core.development.internal.persistence.AgentAccountEntity;
import com.gaterook.core.development.internal.persistence.AgentAccountRepository;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.AgentModelCatalog;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import java.io.IOException;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.Clock;
import java.time.Instant;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.function.Supplier;
import java.util.regex.Pattern;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The accounts of the coding agents (table {@code agent_account}). Each agent has a usual account, the folder its program
 * uses by itself, which GateRook never writes to or deletes; further accounts get a folder of their own,
 * {@code <home>/agents/<agent>/<slug>}, made owner-only. The slug is made here from the name, never taken from the
 * renderer. Rows carry a MAC over what decides where a program or a removal goes ({@link RowMac}): a row that doesn't
 * verify is shown as changed outside GateRook, is never used, never signed again, and can only be removed as a row.
 */
public class AgentAccounts {

  static final String TABLE = "agent_account";
  static final String USUAL_NAME = "Usual";
  private static final Pattern SLUG = Pattern.compile("[a-z0-9-]{1,32}");
  private static final int NAME_MAX = 40;

  /** An account as the module reads it; {@code folder} is where its program keeps its sign-in ({@code null}: a keyring). */
  public record Account(String id, String agent, String name, Path folder, boolean usual, boolean isDefault,
      String signedInAs, String plan, Instant limitedUntil, Instant createdAt, long version, boolean verified) {}

  private final AgentAccountRepository repository;
  private final RowMac mac;
  private final IntegrityAlerts alerts;
  private final Path agentsHome;
  private final Path userHome;
  private final Supplier<Map<String, String>> env;
  private final Clock clock;
  private final TransactionTemplate tx;
  private final RunRows runs;
  private final Masker masker;

  public AgentAccounts(AgentAccountRepository repository, RowMac mac, IntegrityAlerts alerts, GatewayPaths paths,
      Path userHome, Supplier<Map<String, String>> env, Clock clock, PlatformTransactionManager transactions,
      RunRows runs, Masker masker) {
    this.repository = repository;
    this.mac = mac;
    this.alerts = alerts;
    this.agentsHome = paths.home().resolve("agents");
    this.runs = runs;
    this.masker = masker;
    this.userHome = userHome;
    this.env = env;
    this.clock = clock;
    this.tx = new TransactionTemplate(transactions);
  }

  /** The accounts of every agent, in the agents' order; the usual accounts are made on the first call. */
  public List<Account> list() {
    return AgentCatalog.all().stream().flatMap(a -> list(a.id()).stream()).toList();
  }

  public List<Account> list(String agent) {
    AgentSpec spec = spec(agent);
    return tx.execute(s -> {
      List<AgentAccountEntity> rows = repository.findByAgentOrderByCreatedAtAscIdAsc(agent);
      if (rows.stream().noneMatch(AgentAccountEntity::isUsual)) {
        rows = new java.util.ArrayList<>(rows);
        rows.add(saveSigned(new AgentAccountEntity(agent, USUAL_NAME, null, true, rows.isEmpty(), clock.instant())));
      }
      return rows.stream().map(r -> view(spec, r)).toList();
    });
  }

  /** The account, or a 404. */
  public Account get(String id) {
    return tx.execute(s -> view(row(id)));
  }

  /** The account's saved choices, most recent first. The empty ID means the provider default. */
  public List<String> recentModels(String id) {
    return tx.execute(s -> recentModels(trusted(id)));
  }

  public record Selection(String model, String effort) {}

  /** The agent and account used most recently, if the row still verifies. */
  public Optional<Account> lastUsed() {
    return tx.execute(s -> repository.findFirstByLastUsedAtIsNotNullOrderByLastUsedAtDescIdAsc()
        .filter(this::verified).map(this::view));
  }

  /** Read both defaults from the same verified account snapshot. */
  public Selection lastSelection(String id) {
    return tx.execute(s -> {
      AgentAccountEntity row = trusted(id);
      String model = recentModels(row).stream().findFirst().filter(value -> !value.isEmpty()).orElse(null);
      return new Selection(model, row.getRecentEffort());
    });
  }

  private List<String> recentModels(AgentAccountEntity row) {
    String saved = row.getRecentModels();
    List<String> models = saved == null ? runs.recentModels(row.getId()) : List.of(saved.split("\n", -1));
    return models.stream().filter(this::safeHistoryModel).limit(3).toList();
  }

  private boolean safeHistoryModel(String model) {
    return model.isEmpty() || AgentModelCatalog.validModel(model) && masker.looksLikeSecret(model).isEmpty();
  }

  /** Called inside the transaction recording an opened session or an accepted model or effort change. */
  public void rememberSelection(String accountId, String model, String effort) {
    String id = Objects.requireNonNullElse(model, "");
    if (!safeHistoryModel(id)) return;
    tx.executeWithoutResult(s -> {
      AgentAccountEntity row = trusted(accountId);
      var recent = new LinkedHashSet<String>();
      recent.add(id);
      recent.addAll(recentModels(row));
      row.setRecentModels(String.join("\n", recent.stream().limit(3).toList()));
      row.setRecentEffort(effort);
      row.setLastUsedAt(clock.instant());
      saveSigned(row);
    });
  }

  /** Adds an account to {@code agent}: its folder is made, owner-only, under the gateway home. */
  public Account add(String agent, String name) {
    AgentSpec spec = spec(agent);
    String clean = cleanName(name);
    list(agent);
    return tx.execute(s -> {
      List<AgentAccountEntity> rows = repository.findByAgentOrderByCreatedAtAscIdAsc(agent);
      if (spec.maxAccounts() > 0 && rows.size() >= spec.maxAccounts()) {
        throw ProblemException.unprocessable("One account only", spec.name() + " keeps one sign-in on this computer, "
            + "so there is no second account to add.", "/name");
      }
      if (rows.stream().anyMatch(r -> r.getName().equalsIgnoreCase(clean))) {
        throw ProblemException.unprocessable("Name taken", "There is an account named " + clean + " already.",
            "/name");
      }
      Path base = agentsHome.resolve(agent);
      Path folder = freeFolder(base, slug(clean));
      try {
        GatewayPaths.ownerOnlyDirectory(agentsHome);
        GatewayPaths.ownerOnlyDirectory(base);
        GatewayPaths.ownerOnlyDirectory(folder);
      } catch (IOException e) {
        throw new IllegalStateException("Can't create the folder of the account: " + e.getMessage(), e);
      }
      return view(spec, saveSigned(new AgentAccountEntity(agent, clean, folder.toString(), false, false,
          clock.instant())));
    });
  }

  /** Renames the account the person saw at {@code version}. */
  public Account rename(String id, String name, long version) {
    String clean = cleanName(name);
    return tx.execute(s -> {
      AgentAccountEntity row = trusted(id);
      current(row, version);
      if (repository.findByAgentOrderByCreatedAtAscIdAsc(row.getAgent()).stream()
          .anyMatch(r -> !r.getId().equals(id) && r.getName().equalsIgnoreCase(clean))) {
        throw ProblemException.unprocessable("Name taken", "There is an account named " + clean + " already.",
            "/name");
      }
      row.setName(clean);
      return view(saveSigned(row));
    });
  }

  /** Makes the account the default of its agent; the others stop being it. */
  public Account makeDefault(String id) {
    return tx.execute(s -> {
      AgentAccountEntity target = trusted(id);
      List<AgentAccountEntity> rows = repository.findByAgentOrderByCreatedAtAscIdAsc(target.getAgent());
      if (rows.stream().anyMatch(r -> !verified(r))) {
        throw changedOutside("Remove the account that was changed outside GateRook first.");
      }
      for (AgentAccountEntity r : rows) {
        if (r.isDefault() != r.getId().equals(id)) {
          r.setDefault(r.getId().equals(id));
          saveSigned(r);
        }
      }
      return view(row(id));
    });
  }

  /**
   * Removes an added account and its folder, only that folder: nothing that resolves outside
   * {@code <home>/agents/<agent>/}, and no symbolic link followed. The usual account stays. A row that doesn't verify
   * is removed as a row alone; its folder isn't trusted and stays where it is.
   */
  public void remove(String id, long version) {
    tx.executeWithoutResult(s -> {
      AgentAccountEntity row = row(id);
      current(row, version);
      if (row.isUsual()) {
        throw ProblemException.unprocessable("The usual account stays", "It is the folder " + spec(row.getAgent())
            .name() + " uses by itself; GateRook never deletes it. Sign out in the program to leave it.", null);
      }
      if (verified(row)) {
        deleteFolder(row);
      }
      repository.delete(row);
      repository.flush();
      alerts.resolve("agent-account", id);
      if (row.isDefault()) {
        repository.findByAgentOrderByCreatedAtAscIdAsc(row.getAgent()).stream().filter(AgentAccountEntity::isUsual)
            .findFirst().ifPresent(u -> {
              u.setDefault(true);
              saveSigned(u);
            });
      }
    });
  }

  /** Records what the program said about who is signed in; {@code null} forgets it. Not verified by GateRook. */
  public void reportSignedIn(String id, String who) {
    tx.executeWithoutResult(s -> {
      AgentAccountEntity row = trusted(id);
      row.setSignedInAs(who);
      saveSigned(row);
    });
  }

  /**
   * The folder a program of the account must use, checked now: its row verifies, it is
   * {@code <home>/agents/<agent>/<slug>}, and what is on disk resolves inside {@code <home>/agents/<agent>/}.
   * {@code null} for the usual account, whose program finds its folder itself.
   */
  public Path folderFor(String id) {
    return tx.execute(s -> {
      AgentAccountEntity row = trusted(id);
      return row.isUsual() ? null : checkedFolder(row);
    });
  }

  private void deleteFolder(AgentAccountEntity row) {
    Path folder = checkedFolder(row);
    if (!Files.exists(folder, LinkOption.NOFOLLOW_LINKS)) {
      return;
    }
    try {
      Files.walkFileTree(folder, new SimpleFileVisitor<>() {
        @Override
        public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
          Files.delete(file);
          return FileVisitResult.CONTINUE;
        }

        @Override
        public FileVisitResult postVisitDirectory(Path dir, IOException e) throws IOException {
          if (e != null) {
            throw e;
          }
          Files.delete(dir);
          return FileVisitResult.CONTINUE;
        }
      });
    } catch (IOException e) {
      throw new IllegalStateException("Can't remove the folder of the account: " + e.getMessage(), e);
    }
  }

  /** The row's folder, refused unless it is a slug folder of its agent that, on disk, stays inside that folder. */
  private Path checkedFolder(AgentAccountEntity row) {
    Path base = agentsHome.resolve(row.getAgent());
    Path folder = row.getFolder() == null ? null : Path.of(row.getFolder());
    if (folder == null || !folder.equals(base.resolve(String.valueOf(folder.getFileName())))
        || !SLUG.matcher(folder.getFileName().toString()).matches()) {
      throw changedOutside("The folder of this account isn't one GateRook made for it.");
    }
    if (Files.exists(folder, LinkOption.NOFOLLOW_LINKS)) {
      try {
        Path real = folder.toRealPath();
        if (Files.isSymbolicLink(folder) || !real.equals(base.toRealPath().resolve(folder.getFileName()))) {
          throw ProblemException.unprocessable("Folder outside GateRook's", "The folder of this account leads "
              + "outside " + base + ", so GateRook doesn't use or remove it.", null);
        }
      } catch (IOException e) {
        throw new IllegalStateException("Can't check the folder of the account: " + e.getMessage(), e);
      }
    }
    return folder;
  }

  private static Path freeFolder(Path base, String slug) {
    for (int n = 1; n < 1000; n++) {
      String candidate = n == 1 ? slug : slug.substring(0, Math.min(slug.length(), 32 - 1 - String.valueOf(n)
          .length())) + "-" + n;
      Path p = base.resolve(candidate);
      if (!Files.exists(p, LinkOption.NOFOLLOW_LINKS)) {
        return p;
      }
    }
    throw ProblemException.unprocessable("Name taken", "No free folder for this name.", "/name");
  }

  /** Lower-case ASCII letters, digits and single dashes, 1 to 32 of them; {@code account} when nothing is left. */
  static String slug(String name) {
    String s = java.text.Normalizer.normalize(name, java.text.Normalizer.Form.NFKD).replaceAll("\\p{M}+", "")
        .toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]+", "-").replaceAll("^-+|-+$", "");
    if (s.length() > 32) {
      s = s.substring(0, 32).replaceAll("-+$", "");
    }
    return s.isEmpty() ? "account" : s;
  }

  private static String cleanName(String name) {
    String n = name == null ? "" : name.strip();
    if (n.isEmpty() || n.length() > NAME_MAX || n.codePoints().anyMatch(Character::isISOControl)) {
      throw ProblemException.unprocessable("Name", "Give the account a name of 1 to " + NAME_MAX + " characters, "
          + "without line breaks.", "/name");
    }
    return n;
  }

  private static AgentSpec spec(String agent) {
    return AgentCatalog.find(agent).orElseThrow(() -> ProblemException.notFound("Agent not found",
        "GateRook doesn't know an agent called that."));
  }

  private AgentAccountEntity row(String id) {
    return repository.findById(id == null ? "" : id).orElseThrow(() -> ProblemException.notFound(
        "Account not found", "There is no such account."));
  }

  /** The row, refused when its MAC doesn't hold. */
  private AgentAccountEntity trusted(String id) {
    AgentAccountEntity row = row(id);
    if (!verified(row)) {
      throw changedOutside("This account was changed outside GateRook, so it isn't used. Remove it and add it again.");
    }
    return row;
  }

  private static void current(AgentAccountEntity row, long version) {
    if (row.getVersion() != version) {
      throw ProblemException.conflict("Changed meanwhile", "This account changed since you loaded it. Reload and "
          + "try again.");
    }
  }

  private static ProblemException changedOutside(String detail) {
    return ProblemException.conflict("Changed outside GateRook", detail);
  }

  private boolean verified(AgentAccountEntity row) {
    boolean ok = mac.verify(TABLE, row.getId(), row.getVersion(), fields(row), row.getMac());
    if (!ok) {
      alerts.report("agent-account", row.getId(), row.getName() + " (" + row.getAgent() + ")", "agent account row");
    }
    return ok;
  }

  private AgentAccountEntity saveSigned(AgentAccountEntity row) {
    AgentAccountEntity saved = repository.saveAndFlush(row);
    saved.setMac(mac.sign(TABLE, saved.getId(), saved.getVersion(), fields(saved)));
    return repository.saveAndFlush(saved);
  }

  /** What decides where a program or a removal goes; who the program says is signed in doesn't. */
  private JsonNode fields(AgentAccountEntity row) {
    ObjectNode f = mac.fields();
    f.put("agent", row.getAgent());
    f.put("name", row.getName());
    f.put("folder", row.getFolder());
    f.put("usual", row.isUsual());
    f.put("default", row.isDefault());
    f.put("createdAt", row.getCreatedAt().toEpochMilli());
    if (row.getRecentModels() != null) f.put("recentModels", row.getRecentModels());
    if (row.getRecentEffort() != null) f.put("recentEffort", row.getRecentEffort());
    if (row.getLastUsedAt() != null) f.put("lastUsedAt", row.getLastUsedAt().toEpochMilli());
    return f;
  }

  private Account view(AgentAccountEntity row) {
    return view(spec(row.getAgent()), row);
  }

  private Account view(AgentSpec spec, AgentAccountEntity row) {
    Path folder = row.isUsual() ? spec.usualFolder(userHome, env.get()) : Path.of(Objects.requireNonNullElse(
        row.getFolder(), ""));
    return new Account(row.getId(), row.getAgent(), row.getName(), folder, row.isUsual(), row.isDefault(),
        row.getSignedInAs(), row.getPlan(), row.getLimitedUntil(), row.getCreatedAt(), row.getVersion(),
        verified(row));
  }
}
