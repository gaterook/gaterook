package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.Trackers.FolderChoice;
import com.gaterook.core.development.internal.git.GitRunner;
import com.gaterook.core.development.internal.git.Worktrees;
import com.gaterook.core.development.internal.persistence.DevelopmentScopeEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentScopeRepository;
import com.gaterook.core.development.internal.run.InvisibleText;
import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.core.platform.FileGrants;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.Taint;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * What a person set for a project or repository of a connection: the folder of its code, the branch work starts from,
 * the agent and account that take its issues by default, and how an agent stages and releases its work. Plain strings,
 * validated here; the folder arrives only as a grant token of the folder the person picked in the desktop app's dialog,
 * and its real path is stored. A row that doesn't verify is not used and can't be saved over.
 */
@Service
public class TrackerScopes {

  /** A persisted canonical folder and the base branch of runs in that repository. */
  public record Folder(String path, String baseBranch) {
    public String id() {
      return CanonicalJson.sha256Hex(path.getBytes(StandardCharsets.UTF_8));
    }
  }

  /**
   * A rule for agents on a project: a sentence a task's retrospective suggested and the person added, the key of that
   * task ({@code from}, {@code null} when unknown) and when it was added.
   */
  public record Rule(String text, String from, Instant at) {
    /** The same for the same words: the settings page sends it back to keep a rule. */
    public String id() {
      return CanonicalJson.sha256Hex(text.getBytes(StandardCharsets.UTF_8));
    }
  }

  /**
   * How an agent delivers a reviewed revision of a project, in the person's own words: {@code stage} is the staging
   * workflow that Request staging sends, {@code prod} the production workflow that Request production sends. Either is
   * {@code null} until the person describes it.
   */
  public record Workflows(String stage, String prod) {
    public static final Workflows NONE = new Workflows(null, null);

    /** The workflow of {@code env}: {@link #STAGE} or {@link #PROD}. */
    public String of(String env) {
      return STAGE.equals(env) ? stage : prod;
    }

    Workflows with(String env, String text) {
      return STAGE.equals(env) ? new Workflows(text, prod) : new Workflows(stage, text);
    }
  }

  public record Settings(String scopeKey, List<Folder> folders, String baseBranch, String defaultAgent,
      String defaultAccountId, long version, List<Rule> rules, Workflows workflows) {}

  /** The most rules for agents a project keeps: every new run's first message carries all of them. */
  public static final int MAX_RULES = 30;
  /** The longest rule, as long as a retrospective may suggest. */
  static final int MAX_RULE = 400;
  /** The longest delivery workflow: the agent gets the whole of it with each staging or production request. */
  public static final int MAX_WORKFLOW = 4_000;
  /** The environments a project describes a workflow for, by their ids. */
  public static final String STAGE = "stage";
  public static final String PROD = "prod";

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final int MAX_FOLDERS = 64;
  /** White space and control characters of any script, line and paragraph separators among them. */
  private static final Pattern SPACE = Pattern.compile("[\\s\\p{Cntrl}]+", Pattern.UNICODE_CHARACTER_CLASS);
  /** The line breaks a workflow may arrive with; it keeps each as a line feed. */
  private static final Pattern LINE_BREAK = Pattern.compile("\\r\\n?|[\\u0085\\u2028\\u2029]");
  /** Control characters other than a line feed and a tab: a workflow keeps its lines and their indentation. */
  private static final Pattern CONTROL = Pattern.compile("[\\p{Cc}&&[^\\n\\t]]");
  private static final Pattern SCOPE = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._/-]{0,159}");
  private static final Pattern AGENT = Pattern.compile("[a-z][a-z0-9-]{0,31}");
  /** An agent account's id ({@code aa_…}). */
  private static final Pattern ACCOUNT = Pattern.compile("[a-z0-9][a-z0-9_-]{0,35}");

  private final DevelopmentScopeRepository scopes;
  private final TrackerRows rows;
  private final FileGrants grants;
  private final Masker masker;
  private final Worktrees worktrees;
  private final TransactionTemplate readTx;
  private final TransactionTemplate writeTx;

  public TrackerScopes(DevelopmentScopeRepository scopes, TrackerRows rows, FileGrants grants, Masker masker,
      PlatformTransactionManager transactions) {
    this.scopes = scopes;
    this.rows = rows;
    this.grants = grants;
    this.masker = masker;
    this.worktrees = GitRunner.forThisComputer().map(Worktrees::new).orElse(null);
    this.readTx = new TransactionTemplate(transactions);
    this.readTx.setReadOnly(true);
    this.writeTx = new TransactionTemplate(transactions);
  }

  /** The verified settings of a connection by scope key. */
  public Map<String, Settings> of(String connectionId) {
    return readTx.execute(s -> {
      Map<String, Settings> out = new LinkedHashMap<>();
      scopes.findByConnectionId(connectionId).stream().filter(rows::verify)
          .forEach(r -> out.put(r.getScopeKey(), settings(r)));
      return out;
    });
  }

  /** A run may use another project's matching remote only when this scope genuinely has no folder. */
  public Settings get(String connectionId, String scope) {
    return readTx.execute(s -> scopes.findById(new DevelopmentScopeEntity.Key(connectionId, scope))
        .map(row -> {
          requireVerified(row);
          return settings(row);
        }).orElse(null));
  }

  private void requireVerified(DevelopmentScopeEntity row) {
    if (!rows.verify(row)) {
      throw ProblemException.conflict("Changed outside GateRook", "The settings of " + row.getScopeKey()
          + " were changed outside GateRook, so they are not used. Disconnect the ticket system and connect it again.");
    }
  }

  /**
   * Saves the settings of one scope of an existing connection. A blank value clears it.
   *
   * @param folderToken a grant of the project's folder ({@code project-folder}), or {@code null} to keep the folder
   * @param version     the version the page read, or {@code null} for the first save of a scope
   * @param keepRules   the ids of the rules for agents to keep, or {@code null} to keep them all: a save removes
   *                    rules, and only a retrospective adds one ({@link #addRule})
   * @param workflows   both delivery workflows as they are to be, a blank one removed, or {@code null} to keep them
   */
  public Settings save(String connectionId, String scopeKey, String folderToken, String baseBranch,
      String defaultAgent, String defaultAccountId, Long version, List<FolderChoice> choices, List<String> keepRules,
      Workflows workflows) {
    String key = scopeKey(scopeKey);
    String branch = checkedBranch(baseBranch);
    if (choices != null && (choices.size() > MAX_FOLDERS || folderToken != null)) {
      throw ProblemException.unprocessable("Project folders", "Send up to " + MAX_FOLDERS
          + " folders in the folders list.", "/folders");
    }
    String agent = blank(defaultAgent);
    if (agent != null && !AGENT.matcher(agent).matches()) {
      throw ProblemException.unprocessable("Invalid agent", "That is not an agent's id.", "/defaultAgent");
    }
    String account = blank(defaultAccountId);
    if (account != null && !ACCOUNT.matcher(account).matches()) {
      throw ProblemException.unprocessable("Invalid account", "That is not an account's id.", "/defaultAccountId");
    }
    String folder = folderToken == null ? null : grantedFolder(folderToken, false);
    return writeTx.execute(s -> {
      DevelopmentScopeEntity row = scopes.findById(new DevelopmentScopeEntity.Key(connectionId, key)).orElse(null);
      if (row == null) {
        if (version != null) {
          throw ProblemException.conflict("Changed meanwhile", "Reload the settings and try again.");
        }
        row = new DevelopmentScopeEntity(connectionId, key);
      } else {
        requireVerified(row);
        if (version == null || version != row.getVersion()) {
          throw ProblemException.conflict("Changed meanwhile", "These settings were changed in the meantime. Reload "
              + "and try again.");
        }
      }
      List<Folder> previous = folders(row);
      List<Folder> next = new ArrayList<>();
      Map<String, String> tokens = new LinkedHashMap<>();
      if (choices != null) {
        for (FolderChoice choice : choices) {
          if (choice == null || (choice.id() == null) == (choice.folderToken() == null)) {
            throw invalidChoice();
          }
          String path = choice.id() == null ? grantedFolder(choice.folderToken(), false)
              : existing(previous, choice.id()).path();
          if (choice.folderToken() != null) {
            tokens.put(choice.folderToken(), path);
          }
          next.add(new Folder(path, checkedBranch(choice.baseBranch())));
        }
      } else {
        // An older client edits the primary folder only. Keep the rest and their base branches.
        String primary = folder == null ? row.getFolder() : folder;
        if (primary != null) {
          next.add(new Folder(primary, branch));
        }
        next.addAll(previous.stream().skip(1).toList());
        if (folderToken != null) {
          tokens.put(folderToken, folder);
        }
      }
      if (new HashSet<>(next.stream().map(Folder::path).toList()).size() != next.size()) {
        throw ProblemException.unprocessable("Duplicate folder", "Choose each project folder only once.", "/folders");
      }
      row.setFolder(next.isEmpty() ? null : next.getFirst().path());
      row.set(next.isEmpty() ? branch : next.getFirst().baseBranch(), agent, account);
      ArrayNode additional = JSON.createArrayNode();
      next.stream().skip(1).forEach(f -> additional.addObject().put("folder", f.path())
          .put("baseBranch", f.baseBranch()));
      row.setAdditionalFolders(additional.isEmpty() ? null : additional.toString());
      if (keepRules != null) {
        row.setRules(json(kept(rules(row), keepRules)));
      }
      if (workflows != null) {
        Workflows current = workflows(row);
        row.setDeliveryWorkflows(json(new Workflows(
            checkedWorkflow(current.stage(), workflows.stage(), "/workflows/stage"),
            checkedWorkflow(current.prod(), workflows.prod(), "/workflows/prod"))));
      }
      Settings saved = settings(rows.saveSigned(row));
      tokens.forEach((token, path) -> {
        if (!path.equals(grantedFolder(token, true))) {
          throw invalidChoice();
        }
      });
      return saved;
    });
  }

  /**
   * Sets one delivery workflow of a scope, as the person wrote it in a task's Delivery section; a blank text removes
   * it, so the next request asks for it again. Only the person's own page calls this: a workflow goes to an agent with
   * each request, so no agent and no ticket can set one.
   *
   * @param env      {@link #STAGE} or {@link #PROD}
   * @param previous the workflow the page read, or {@code null} when it read none: one changed in the meantime is not
   *                 overwritten
   * @return the scope's workflows after the change
   */
  public Workflows saveWorkflow(String connectionId, String scopeKey, String env, String text, String previous) {
    String key = scopeKey(scopeKey);
    String stage = workflowEnv(env);
    String next = workflowText(text, "/text");
    String read = previous == null || previous.isEmpty() ? null : previous;
    return writeTx.execute(s -> {
      DevelopmentScopeEntity row = scopes.findById(new DevelopmentScopeEntity.Key(connectionId, key)).orElse(null);
      if (row == null) {
        row = new DevelopmentScopeEntity(connectionId, key);
      } else {
        requireVerified(row);
      }
      Workflows current = workflows(row);
      if (!Objects.equals(current.of(stage), read)) {
        throw ProblemException.conflict("Changed meanwhile", "This workflow was changed in the meantime. Reload it and "
            + "try again.");
      }
      if (Objects.equals(current.of(stage), next)) {
        return current;
      }
      row.setDeliveryWorkflows(json(current.with(stage, next)));
      return workflows(rows.saveSigned(row));
    });
  }

  /**
   * A workflow the project's own save sends: one sent back as it is stored stays as it is, so a check that changed
   * since it was saved, such as a secret the masker came to know, never blocks a save that leaves it alone.
   */
  private String checkedWorkflow(String stored, String sent, String pointer) {
    return sent != null && sent.equals(stored) ? stored : workflowText(sent, pointer);
  }

  private static String workflowEnv(String env) {
    if (!STAGE.equals(env) && !PROD.equals(env)) {
      throw ProblemException.unprocessable("Delivery stage", "A workflow is for stage or prod.", "/env");
    }
    return env;
  }

  /**
   * A delivery workflow as it is kept: its lines and their indentation, without invisible characters, other control
   * characters, trailing spaces or blank lines at either end; {@code null} when nothing is left. A workflow longer than
   * {@link #MAX_WORKFLOW} characters is refused, and so is one with a value that looks like a secret: an agent gets
   * the person's messages masked, so the workflow would reach it broken, and a project's settings keep no secret.
   */
  private String workflowText(String text, String pointer) {
    if (text == null) {
      return null;
    }
    String plain = CONTROL.matcher(InvisibleText.strip(LINE_BREAK.matcher(text).replaceAll("\n"))).replaceAll("");
    // A lone surrogate isn't a character: kept, it would change on its way into the database and the row's MAC with it.
    plain = plain.codePoints().filter(c -> Character.getType(c) != Character.SURROGATE)
        .collect(StringBuilder::new, StringBuilder::appendCodePoint, StringBuilder::append).toString();
    List<String> lines = plain.lines().map(String::stripTrailing).toList();
    int start = 0;
    int end = lines.size();
    while (start < end && lines.get(start).isEmpty()) {
      start++;
    }
    while (end > start && lines.get(end - 1).isEmpty()) {
      end--;
    }
    String kept = String.join("\n", lines.subList(start, end));
    if (kept.isEmpty()) {
      return null;
    }
    if (kept.length() > MAX_WORKFLOW) {
      throw ProblemException.unprocessable("Workflow too long", "Describe the workflow in at most "
          + String.format(Locale.ROOT, "%,d", MAX_WORKFLOW) + " characters.", pointer);
    }
    if (masker.text(kept, new Taint(), MaskPolicy.SECRETS_ONLY).outcome().masked()) {
      throw ProblemException.unprocessable("Remove the secret", "The workflow holds a value that looks like a "
          + "password, token or key. Agents would get it masked: say where the agent finds the credential instead.",
          pointer);
    }
    return kept;
  }

  /** Inspect only a current folder of this scope or a live native project-folder grant. */
  public Worktrees.Branches branches(String connectionId, String scope, String id, String token) {
    String key = scopeKey(scope);
    if ((id == null) == (token == null)) {
      throw invalidChoice();
    }
    String path;
    if (token != null) {
      path = grantedFolder(token, false);
    } else {
      Settings set = get(connectionId, key);
      path = existing(set == null ? List.of() : set.folders(), id).path();
    }
    if (worktrees == null) {
      throw ProblemException.conflict("Git not installed", "Install git to list branches on this computer.");
    }
    try {
      return worktrees.branches(Path.of(path));
    } catch (GitRunner.GitException e) {
      throw ProblemException.unprocessable("Project branches", e.getMessage(), "/folders");
    }
  }

  public static Folder existing(List<Folder> folders, String id) {
    return folders.stream().filter(f -> f.id().equals(id)).findFirst().orElseThrow(TrackerScopes::invalidChoice);
  }

  private static ProblemException invalidChoice() {
    return ProblemException.unprocessable("Project folder", "Choose a folder from this project's settings or "
        + "use the folder picker.", "/folders");
  }

  private static String scopeKey(String key) {
    if (key == null || !SCOPE.matcher(key).matches() || key.contains("..") || key.contains("//") || key.endsWith("/")) {
      throw ProblemException.unprocessable("Invalid project", "That is not the key of a project or repository.",
          "/scope");
    }
    return key;
  }

  private static String checkedBranch(String text) {
    String branch = blank(text);
    if (branch != null && !Worktrees.validBranch(branch)) {
      throw ProblemException.unprocessable("Invalid branch", "Use a branch name without spaces, like main or "
          + "release/2.0.", "/baseBranch");
    }
    return branch;
  }

  /**
   * Adds {@code text}, the rule a task's retrospective suggested, last to the rules for agents of a scope; {@code from}
   * is that task's key. A rule the scope already has, the same words whatever their case and spacing, isn't added
   * again. A scope with {@link #MAX_RULES} rules takes no more until the person removes one.
   *
   * @return whether the rule was added
   */
  public boolean addRule(String connectionId, String scopeKey, String text, String from, Instant at) {
    String key = scopeKey(scopeKey);
    String rule = ruleText(text);
    String source = from == null ? null : plain(from);
    if (source != null && source.length() > 200) {
      source = source.substring(0, 200);
    }
    String task = source == null || source.isEmpty() ? null : source;
    return Boolean.TRUE.equals(writeTx.execute(s -> {
      DevelopmentScopeEntity row = scopes.findById(new DevelopmentScopeEntity.Key(connectionId, key)).orElse(null);
      if (row == null) {
        row = new DevelopmentScopeEntity(connectionId, key);
      } else {
        requireVerified(row);
      }
      List<Rule> rules = rules(row);
      if (has(rules, rule)) {
        return false;
      }
      if (rules.size() >= MAX_RULES) {
        throw ProblemException.conflict("Too many rules", key + " has " + MAX_RULES + " rules for agents, as many "
            + "as a project keeps. Remove one in Ticket systems, then add this one, or skip it.");
      }
      List<Rule> next = new ArrayList<>(rules);
      next.add(new Rule(rule, task, at));
      row.setRules(json(next));
      rows.saveSigned(row);
      return true;
    }));
  }

  /** A rule as it is kept: one line of at most {@link #MAX_RULE} characters. */
  private static String ruleText(String text) {
    String rule = text == null ? "" : plain(text);
    if (rule.isEmpty() || rule.length() > MAX_RULE) {
      throw ProblemException.unprocessable("Invalid rule", "A rule for agents is one sentence of at most " + MAX_RULE
          + " characters.", "/rule");
    }
    return rule;
  }

  /** Whether {@code rules} hold {@code text} already: the same words, whatever their case and spacing. */
  public static boolean has(List<Rule> rules, String text) {
    String same = comparable(plain(text == null ? "" : text));
    return rules.stream().anyMatch(r -> comparable(r.text()).equals(same));
  }

  /** {@code text} on one line, as the person reads it: without invisible characters, its white space single. */
  private static String plain(String text) {
    return SPACE.matcher(InvisibleText.strip(text)).replaceAll(" ").strip();
  }

  private static String comparable(String rule) {
    return rule.toLowerCase(Locale.ROOT);
  }

  /** The rules of {@code rules} whose ids {@code keep} names, in their order. An id of no rule is refused. */
  private static List<Rule> kept(List<Rule> rules, List<String> keep) {
    Set<String> ids = new HashSet<>();
    for (String id : keep) {
      if (id == null || !ids.add(id) || rules.stream().noneMatch(r -> r.id().equals(id))) {
        throw ProblemException.unprocessable("Rules for agents", "That rule is no longer in this project's settings. "
            + "Reload them and try again.", "/rules");
      }
    }
    return rules.stream().filter(r -> ids.contains(r.id())).toList();
  }

  private static List<Rule> rules(DevelopmentScopeEntity row) {
    if (row.getRules() == null) {
      return List.of();
    }
    List<Rule> rules = new ArrayList<>();
    JSON.readTree(row.getRules()).forEach(r -> rules.add(new Rule(r.get("text").asString(),
        r.path("from").asString(null), Instant.parse(r.get("at").asString()))));
    return List.copyOf(rules);
  }

  private static String json(List<Rule> rules) {
    if (rules.isEmpty()) {
      return null;
    }
    ArrayNode list = JSON.createArrayNode();
    rules.forEach(r -> {
      ObjectNode one = list.addObject().put("text", r.text());
      if (r.from() != null) {
        one.put("from", r.from());
      }
      one.put("at", r.at().toString());
    });
    return list.toString();
  }

  private static Workflows workflows(DevelopmentScopeEntity row) {
    if (row.getDeliveryWorkflows() == null) {
      return Workflows.NONE;
    }
    JsonNode stored = JSON.readTree(row.getDeliveryWorkflows());
    return new Workflows(stored.path(STAGE).asString(null), stored.path(PROD).asString(null));
  }

  private static String json(Workflows workflows) {
    if (workflows.stage() == null && workflows.prod() == null) {
      return null;
    }
    ObjectNode stored = JSON.createObjectNode();
    if (workflows.stage() != null) {
      stored.put(STAGE, workflows.stage());
    }
    if (workflows.prod() != null) {
      stored.put(PROD, workflows.prod());
    }
    return stored.toString();
  }

  /** The projects that took {@code accountId} by default forget it: their runs take the agent's default again. */
  public void forgetAccount(String accountId) {
    writeTx.executeWithoutResult(s -> scopes.findByDefaultAccountId(accountId).stream().filter(rows::verify)
        .forEach(row -> {
          row.set(row.getBaseBranch(), row.getDefaultAgent(), null);
          rows.saveSigned(row);
        }));
  }

  /** The real path of the folder a grant names: a folder the person picked, links resolved. */
  private String grantedFolder(String token, boolean redeem) {
    Path picked;
    try {
      picked = redeem ? grants.take(token, FileGrants.Purpose.PROJECT_FOLDER)
          : grants.peek(token, FileGrants.Purpose.PROJECT_FOLDER);
    } catch (IllegalArgumentException e) {
      throw ProblemException.unprocessable("Choose the folder again", "That folder choice is no longer valid. Choose "
          + "the folder again.", "/folderToken");
    }
    try {
      Path real = picked.toRealPath();
      if (!real.equals(picked) || !Files.isDirectory(real)) {
        throw new IOException("not a folder");
      }
      return real.toString();
    } catch (IOException e) {
      throw ProblemException.unprocessable("Folder not found", picked + " is not a folder any more. Choose the "
          + "folder again.", "/folderToken");
    }
  }

  private static List<Folder> folders(DevelopmentScopeEntity row) {
    List<Folder> folders = new ArrayList<>();
    if (row.getFolder() != null) {
      folders.add(new Folder(row.getFolder(), row.getBaseBranch()));
    }
    if (row.getAdditionalFolders() != null) {
      JSON.readTree(row.getAdditionalFolders()).forEach(f -> folders.add(new Folder(f.get("folder").asString(),
          f.path("baseBranch").asString(null))));
    }
    return List.copyOf(folders);
  }

  private static Settings settings(DevelopmentScopeEntity row) {
    return new Settings(row.getScopeKey(), folders(row), row.getBaseBranch(), row.getDefaultAgent(),
        row.getDefaultAccountId(), row.getVersion(), rules(row), workflows(row));
  }

  private static String blank(String text) {
    return text == null || text.isBlank() ? null : text.strip();
  }
}
