package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.RunTickets.Role;
import com.gaterook.core.platform.ProblemException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.EnumSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/** Version one of the server-owned task policies. Existing runs without a profile use the original stage rules. */
public final class WorkProfiles {
  public static final int VERSION = 1;
  public record Policy(String workProfile, int version, List<String> stages, List<String> reviewers,
      List<String> requirements, List<String> requiredStages, long revision) {}

  private static final Pattern CAMEL = Pattern.compile("(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])");
  private static final Pattern BOUNDARY = Pattern.compile(
      "(?<![a-z0-9])(?:auth|authori[sz](?:ation|e[ds]?)|authentication|oauth|credentials?|permissions?|secrets?|"
          + "security|crypto|vault|migrations?|schema|protocol|connector[ _/-]?api|tenant|acl|keychain|"
          + "row[ _/-]?mac|private[ _/-]key|session[ _/-]cookie|(?:access|auth|refresh|bearer)[ _/-]tokens?|"
          + "shared[ _/-]data|access[ _/-]control|(?:data|access|user|tenant|credential|shared)[ _/-]scop(?:e|ing)|"
          + "public[ _/-]api|signed[ _/-](?:package|record)|signature[ _/-]validation)(?![a-z0-9])");
  private WorkProfiles() {}

  public static String validate(String profile) {
    if (profile != null && !Set.of("quick", "standard", "tdd").contains(profile)) {
      throw ProblemException.unprocessable("Work profile", "Choose quick, standard or tdd.", "/workProfile");
    }
    return profile;
  }

  public static boolean sensitive(String text) {
    return text != null && BOUNDARY.matcher(CAMEL.matcher(text).replaceAll(" ").toLowerCase(Locale.ROOT)).find();
  }

  public static Set<Stage> off(String profile, Set<Stage> additional) {
    if (profile == null) return PipelineRules.off(additional);
    Set<Stage> off = switch (validate(profile)) {
      case "quick" -> EnumSet.of(Stage.BRIEF, Stage.PLAN, Stage.PLAN_REVIEW, Stage.TEST_PLAN, Stage.CLOSE);
      case "standard" -> EnumSet.of(Stage.PLAN_REVIEW, Stage.TEST_PLAN, Stage.CLOSE);
      default -> EnumSet.noneOf(Stage.class);
    };
    for (Stage stage : additional) {
      if (!off.contains(stage) && stage != Stage.CLOSE) {
        throw ProblemException.unprocessable("Required stage", stage.label() + " is required by this work profile.",
            "/stagesOff");
      }
    }
    off.addAll(additional);
    return off;
  }

  public static List<Role> roles(PipelineRows.Pipeline p) {
    return roles(p.workProfile(), "high".equals(p.risk()));
  }

  private static List<Role> roles(String profile, boolean sensitive) {
    if (profile == null) return Role.CHECKS;
    if ("quick".equals(profile)) return List.of();
    return sensitive ? List.of(Role.CODE_REVIEW, Role.SECURITY) : List.of(Role.CODE_REVIEW);
  }

  public static Policy policy(String profile, Set<Stage> off, boolean sensitive) {
    return policy(profile, off, sensitive, 0L);
  }

  public static Policy policy(String profile, Set<Stage> off, boolean sensitive, long revision) {
    if (profile == null) return null;
    List<String> requirements = new ArrayList<>();
    requirements.add(switch (profile) {
      case "quick" -> "Run the smallest relevant check. A content or rendering check can verify a copy change.";
      case "standard" -> "Run the affected suites and the applicable build or type check.";
      default -> "Agree the executable plan, record each expected RED, then verify the same behavior at GREEN.";
    });
    if (sensitive) requirements.add("A security, access, data or public contract boundary requires an independent security review.");
    requirements.add("Apply the checks required by repository rules. Use a local, isolated executor for automated checks.");
    return new Policy(profile, VERSION, Arrays.stream(Stage.values()).filter(s -> !off.contains(s))
        .map(Stage::id).toList(), roles(profile, sensitive).stream().map(Role::part).toList(), List.copyOf(requirements),
        Arrays.stream(Stage.values()).filter(s -> !off.contains(s) && s != Stage.CLOSE).map(Stage::id).toList(), revision);
  }

  public static boolean changeable(PipelineRows.Pipeline p, Stage stage) {
    return PipelineRules.changeable(stage, p.stage()) && (p.workProfile() == null || stage == Stage.CLOSE && "tdd".equals(p.workProfile()));
  }
}
