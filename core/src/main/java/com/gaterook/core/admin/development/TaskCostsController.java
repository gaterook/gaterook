package com.gaterook.core.admin.development;

import com.gaterook.core.development.TaskCosts;
import java.time.Instant;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Task usage on Insights uses the selected time range independently of the gateway Activity query. */
@RestController
@RegisterReflectionForBinding({TaskCosts.Report.class, TaskCosts.Task.class, TaskCosts.Model.class, TaskCosts.Totals.class})
class TaskCostsController {
  private final TaskCosts costs;

  TaskCostsController(TaskCosts costs) {
    this.costs = costs;
  }

  @GetMapping("/api/development/task-costs")
  TaskCosts.Report read(@RequestParam(required = false) Instant from, @RequestParam(required = false) Instant to) {
    return costs.read(from, to);
  }
}
