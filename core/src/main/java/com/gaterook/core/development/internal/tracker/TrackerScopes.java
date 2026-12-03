package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.internal.persistence.DevelopmentScopeEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentScopeRepository;
import com.gaterook.core.platform.FileGrants;
import com.gaterook.core.platform.ProblemException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * What a person set for a project or repository of a connection: the folder of its code, the branch work starts from
 * and the agent and account that take its issues by default. Plain strings, validated here; the folder arrives only as
 * a grant token of the folder the person picked in the desktop app's dialog, and its real path is stored. A row that
 * doesn't verify is not used and can't be saved over.
 */
@Service
public class TrackerScopes {

  /** What the person chose; any part may be {@code null}. {@code folder} is a real path. */
  public record Settings(String scopeKey, String folder, String baseBranch, String defaultAgent,
      String defaultAccountId, long version) {}

  private static final Pattern SCOPE = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._/-]{0,159}");
  private static final Pattern BRANCH = Pattern.compile("[A-Za-z0-9._/-]{1,255}");
  private static final Pattern AGENT = Pattern.compile("[a-z][a-z0-9-]{0,31}");
  /** An agent account's id ({@code aa_…}). */
  private static final Pattern ACCOUNT = Pattern.compile("[a-z0-9][a-z0-9_-]{0,35}");

  private final DevelopmentScopeRepository scopes;
  private final TrackerRows rows;
  private final FileGrants grants;
  private final TransactionTemplate readTx;
  private final TransactionTemplate writeTx;

  public TrackerScopes(DevelopmentScopeRepository scopes, TrackerRows rows, FileGrants grants,
      PlatformTransactionManager transactions) {
    this.scopes = scopes;
    this.rows = rows;
    this.grants = grants;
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

  /**
   * Saves the settings of one scope of an existing connection. A blank value clears it.
   *
   * @param folderToken a grant of the project's folder ({@code project-folder}), or {@code null} to keep the folder
   * @param version     the version the page read, or {@code null} for the first save of a scope
   */
  public Settings save(String connectionId, String scopeKey, String folderToken, String baseBranch,
      String defaultAgent, String defaultAccountId, Long version) {
    String key = scopeKey == null ? "" : scopeKey;
    if (!SCOPE.matcher(key).matches() || key.contains("..") || key.contains("//") || key.endsWith("/")) {
      throw ProblemException.unprocessable("Invalid project", "That is not the key of a project or repository.",
          "/scope");
    }
    String branch = blank(baseBranch);
    if (branch != null && !branch(branch)) {
      throw ProblemException.unprocessable("Invalid branch", "Use a branch name without spaces, like main or "
          + "release/2.0.", "/baseBranch");
    }
    String agent = blank(defaultAgent);
    if (agent != null && !AGENT.matcher(agent).matches()) {
      throw ProblemException.unprocessable("Invalid agent", "That is not an agent's id.", "/defaultAgent");
    }
    String account = blank(defaultAccountId);
    if (account != null && !ACCOUNT.matcher(account).matches()) {
      throw ProblemException.unprocessable("Invalid account", "That is not an account's id.", "/defaultAccountId");
    }
    String folder = folderToken == null ? null : folder(folderToken);
    return writeTx.execute(s -> {
      DevelopmentScopeEntity row = scopes.findById(new DevelopmentScopeEntity.Key(connectionId, key)).orElse(null);
      if (row == null) {
        row = new DevelopmentScopeEntity(connectionId, key);
      } else {
        if (!rows.verify(row)) {
          throw ProblemException.conflict("Changed outside GateRook", "The settings of " + key + " were changed "
              + "outside GateRook, so they are not used. Disconnect the ticket system and connect it again.");
        }
        if (version == null || version != row.getVersion()) {
          throw ProblemException.conflict("Changed meanwhile", "These settings were changed in the meantime. Reload "
              + "and try again.");
        }
      }
      row.set(branch, agent, account);
      if (folder != null) {
        row.setFolder(folder);
      }
      return settings(rows.saveSigned(row));
    });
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
  private String folder(String token) {
    Path picked;
    try {
      picked = grants.take(token, FileGrants.Purpose.PROJECT_FOLDER);
    } catch (IllegalArgumentException e) {
      throw ProblemException.unprocessable("Choose the folder again", "That folder choice is no longer valid. Choose "
          + "the folder again.", "/folderToken");
    }
    try {
      Path real = picked.toRealPath();
      if (!Files.isDirectory(real)) {
        throw new IOException("not a folder");
      }
      return real.toString();
    } catch (IOException e) {
      throw ProblemException.unprocessable("Folder not found", picked + " is not a folder any more. Choose the "
          + "folder again.", "/folderToken");
    }
  }

  private static Settings settings(DevelopmentScopeEntity row) {
    return new Settings(row.getScopeKey(), row.getFolder(), row.getBaseBranch(), row.getDefaultAgent(),
        row.getDefaultAccountId(), row.getVersion());
  }

  private static String blank(String text) {
    return text == null || text.isBlank() ? null : text.strip();
  }

  /** A git branch name the way {@code git check-ref-format} would take it, within a plain character set. */
  static boolean branch(String name) {
    return BRANCH.matcher(name).matches() && !name.startsWith("-") && !name.startsWith("/") && !name.endsWith("/")
        && !name.endsWith(".") && !name.endsWith(".lock") && !name.contains("..") && !name.contains("//")
        && !name.contains("/.") && !name.contains(".lock/");
  }
}
