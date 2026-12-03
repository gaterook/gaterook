package com.gaterook.core.admin.development;

import com.gaterook.core.development.TaskSkills;
import com.gaterook.core.platform.ProblemException;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Only the signed desktop admin API can connect or disconnect sets. */
@RestController
@RegisterReflectionForBinding({TaskSkills.Skill.class, TaskSkills.SkillSet.class})
class SkillSetsController {
  static final String PATH = "/api/development/skill-sets";
  private final TaskSkills skills;

  SkillSetsController(TaskSkills skills) {
    this.skills = skills;
  }

  @GetMapping(PATH)
  List<TaskSkills.SkillSet> list() {
    return skills.snapshot().sets();
  }

  @PostMapping(PATH)
  ResponseEntity<TaskSkills.SkillSet> connect(@RequestBody JsonNode request) {
    StrictBody.object(request, Set.of("name", "files"));
    JsonNode files = request.path("files");
    if (!files.isArray() || files.size() > 64) {
      throw ProblemException.unprocessable("Skill files", "Provide up to 64 SKILL.md documents.", "/files");
    }
    List<TaskSkills.File> documents = new ArrayList<>();
    for (JsonNode file : files) {
      StrictBody.object(file, Set.of("path", "content"));
      documents.add(new TaskSkills.File(StrictBody.text(file, "path"), StrictBody.text(file, "content")));
    }
    return ResponseEntity.status(201).body(skills.connect(StrictBody.text(request, "name"), documents));
  }

  @DeleteMapping(PATH + "/{id}")
  ResponseEntity<Void> disconnect(@PathVariable String id) {
    skills.disconnect(id);
    return ResponseEntity.noContent().build();
  }
}
