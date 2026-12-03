package com.gaterook.core.admin.teams;

import com.gaterook.core.platform.FileGrants;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.Organizations;
import java.io.IOException;
import java.io.StringWriter;
import java.io.UncheckedIOException;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.List;
import java.util.stream.Collectors;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.ObjectMapper;

/** Exports the current member's verified company history. Native writes require the desktop's file grant. */
@RestController
@RegisterReflectionForBinding({CompanyHistoryExport.Request.class, CompanyHistoryExport.Exported.class, CompanyHistoryExport.Row.class})
class CompanyHistoryExport {
  record Request(String format, String saveToken) {}
  record Exported(int rows, String content) {}
  record Row(String company, long sequence, String at, String change, String target, String actor, List<String> signers, String status) {}

  private final Organizations organizations;
  private final FileGrants files;
  private final ObjectMapper json;

  CompanyHistoryExport(Organizations organizations, FileGrants files, ObjectMapper json) {
    this.organizations = organizations;
    this.files = files;
    this.json = json;
  }

  @PostMapping("/api/orgs/{org}/history/export")
  Exported export(@PathVariable String org, @RequestBody Request request) {
    if (!"csv".equals(request.format()) && !"jsonl".equals(request.format())) {
      throw ProblemException.unprocessable("Choose a format", "Export as CSV or JSONL.", "/format");
    }
    var company = organizations.get(org);
    if (!company.followed() || company.role() == null || company.unconfirmed() || company.key() == null || company.key().problem() != null) {
      throw ProblemException.conflict("History unavailable", "Verify your membership and the company history before exporting it.");
    }
    var entries = organizations.history(org);
    try {
      if (request.saveToken() == null) {
        var out = new StringWriter();
        write(out, company.name(), entries, request.format());
        return new Exported(entries.size(), out.toString());
      }
      Path target;
      try {
        target = files.take(request.saveToken(), FileGrants.Purpose.AUDIT_EXPORT);
      } catch (IllegalArgumentException e) {
        throw ProblemException.unprocessable("Choose the file again", e.getMessage(), "/saveToken");
      }
      Path temp = Files.createTempFile(target.getParent(), ".gaterook-history-", ".tmp");
      try {
        GatewayPaths.ownerOnlyFile(temp);
        try (var out = Files.newBufferedWriter(temp, StandardCharsets.UTF_8)) {
          write(out, company.name(), entries, request.format());
        }
        Files.move(temp, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
      } finally {
        Files.deleteIfExists(temp);
      }
      return new Exported(entries.size(), null);
    } catch (IOException e) {
      throw new UncheckedIOException("Could not write the company history export", e);
    }
  }

  void write(Writer out, String company, List<Organizations.HistoryEntry> entries, String format) throws IOException {
    boolean csv = "csv".equals(format);
    if (csv) out.write("company,sequence,at,change,target,actor,signers,status\r\n");
    for (var entry : entries) {
      var signers = entry.signedBy();
      String target = "";
      for (var field : List.of("address", "name", "team", "domain", "device")) {
        if (entry.fields().path(field).isString()) {
          target = entry.fields().get(field).asString();
          break;
        }
      }
      var row = new Row(company, entry.seq(), entry.at().toString(), entry.op(), target, signers.isEmpty() ? "" : signers.getFirst(), signers, "Verified");
      if (csv) {
        out.write(List.of(row.company(), Long.toString(row.sequence()), row.at(), row.change(), row.target(), row.actor(),
            String.join(", ", signers), row.status()).stream().map(CompanyHistoryExport::csvField).collect(Collectors.joining(",")));
        out.write("\r\n");
      } else {
        out.write(json.writeValueAsString(row));
        out.write("\n");
      }
    }
  }

  private static String csvField(String value) {
    String trimmed = value.stripLeading();
    boolean formula = !trimmed.isEmpty() && "=+-@".indexOf(trimmed.charAt(0)) >= 0;
    return "\"" + (formula ? "'" : "") + value.replace("\"", "\"\"") + "\"";
  }
}
