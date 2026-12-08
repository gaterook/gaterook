package com.gaterook.core.development;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.session.AgentModelCatalog.ClassificationModel;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import tools.jackson.databind.json.JsonMapper;

/** A tool-free Codex model profile. Normal coding model metadata enables native tools even with shell access off. */
final class CodexInferenceModel {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private CodexInferenceModel() {}

  private static final Path MAC_SANDBOX = Path.of("/usr/bin/sandbox-exec");
  private static final String MAC_PROFILE = "(version 1)(allow default)(deny file-read* "
      + "(literal (param \"GLOBAL\")) (literal (param \"OVERRIDE\")))";

  static Launch launch(Launch account, Path cwd, ClassificationModel model, String instructions,
      List<CreateRequest.Image> pictures, boolean jsonOutput) throws IOException {
    Path home = model.accountHome().toRealPath();
    Path global = home.resolve("AGENTS.md");
    Path override = home.resolve("AGENTS.override.md");
    // Codex still reads global instructions when user config and project docs are disabled. Keep the sign-in in its
    // original home and restrict the inference process. A symbolic link could resolve outside the literal denial.
    if (Files.isSymbolicLink(global) || Files.isSymbolicLink(override)) return null;
    boolean mac = System.getProperty("os.name", "").toLowerCase(Locale.ROOT).startsWith("mac");
    List<String> args = args(cwd, model.id(), instructions, pictures, jsonOutput);
    if (mac && Files.isExecutable(MAC_SANDBOX)) {
      var command = new ArrayList<>(List.of("-D", "GLOBAL=" + global, "-D", "OVERRIDE=" + override, "-p", MAC_PROFILE,
          account.program().toString()));
      command.addAll(args);
      return new Launch(MAC_SANDBOX, List.copyOf(command), account.env());
    }
    if (!Files.notExists(global, LinkOption.NOFOLLOW_LINKS) || !Files.notExists(override, LinkOption.NOFOLLOW_LINKS)) return null;
    return new Launch(account.program(), args, account.env());
  }

  private static List<String> args(Path cwd, String model, String instructions, List<CreateRequest.Image> pictures,
      boolean jsonOutput) throws IOException {
    Path metadata = metadata(cwd, model, instructions, !pictures.isEmpty(), false);
    var args = new ArrayList<>(List.of("exec", "--strict-config", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--sandbox",
        "read-only", "--skip-git-repo-check", "--model", model,
        "-c", "model_catalog_json=" + JSON.writeValueAsString(metadata.toString()), "-c", "model_reasoning_effort=\"low\"",
        "-c", "web_search=\"disabled\"", "-c", "mcp_servers={}", "-c", "project_doc_max_bytes=0",
        "-c", "project_root_markers=[]", "-c", "include_environment_context=false", "-c", "skills.include_instructions=false",
        "-c", "tools.experimental_request_user_input.enabled=false", "-c", "tools.update_plan.enabled=false",
        "--disable", "plugins", "--disable", "apps", "--disable", "hooks", "--disable", "shell_tool",
        "--disable", "unified_exec", "--disable", "view_image", "--disable", "browser_use", "--disable", "computer_use",
        "--disable", "image_generation", "--disable", "multi_agent", "--disable", "multi_agent_v2", "--disable", "skill_search",
        "--disable", "code_mode", "--disable", "code_mode_host", "--disable", "in_app_browser", "--disable", "artifact",
        "--disable", "goals"));
    if (jsonOutput) args.add("--json");
    for (CreateRequest.Image picture : pictures) {
      // The validator assigns the name. Only the private copy is exposed to the CLI.
      Path file = Files.write(cwd.resolve(picture.name()), picture.data(), StandardOpenOption.CREATE_NEW);
      args.addAll(List.of("--image", file.toString()));
    }
    args.addAll(List.of("--", "-"));
    return List.copyOf(args);
  }

  /** Supply only the native tools needed by the selected provider operation. */
  static Path metadata(Path cwd, String model, String instructions, boolean images, boolean coding) throws IOException {
    var catalog = JSON.createObjectNode();
    var profile = catalog.putArray("models").addObject();
    profile.put("slug", model).put("display_name", model)
        .put("description", coding ? "TurboCode worker" : "Tool-free inference")
        .put("base_instructions", instructions).put("default_reasoning_level", "low")
        .put("shell_type", coding ? "unified_exec" : "disabled")
        .put("visibility", "list").put("priority", 0).put("supported_in_api", true).put("support_verbosity", false)
        .put("supports_search_tool", false).put("node_repl_disabled", true);
    var inputs = profile.putArray("input_modalities").add("text");
    if (images) inputs.add("image");
    profile.putArray("supported_reasoning_levels").addObject().put("effort", "low").put("description", "Low effort");
    profile.putArray("experimental_supported_tools");
    profile.putObject("truncation_policy").put("mode", "tokens").put("limit", 10000);
    Path file = cwd.resolve(coding ? "worker-model.json" : "classifier-model.json");
    return Files.writeString(file, catalog.toString(), StandardOpenOption.CREATE_NEW);
  }
}
