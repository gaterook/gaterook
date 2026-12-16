package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

class MergeInboxTest {
  @Test
  void anAgentNeverWaitsForItselfToAct() throws Exception {
    var inbox = new MergeInbox(0);
    for (String state : java.util.List.of("direct", "test")) {
      var assignment = inbox.send(state, "Your next step", null);
      assertThat(CompletableFuture.supplyAsync(() -> inbox.read(assignment.revision(), true))
          .get(2, TimeUnit.SECONDS)).isEqualTo(assignment);
    }
  }

  @Test
  void waitersSeeTheNextMessageEvenIfItArrivesBeforeTheyBlock() throws Exception {
    var inbox = new MergeInbox(2);
    var queued = inbox.send("queued", "In queue", null);
    var next = CompletableFuture.supplyAsync(() -> inbox.read(queued.revision(), true));
    var checking = inbox.send("checking", "Testing with PAY-2", "abc");
    assertThat(next.get(2, TimeUnit.SECONDS)).isEqualTo(checking);
    assertThat(inbox.read(queued.revision(), true)).isEqualTo(checking);
    assertThat(inbox.read(checking.revision(), false)).isEqualTo(checking);
    var done = inbox.send("merged", "Passed", "abc");
    assertThat(inbox.read(done.revision(), true)).isEqualTo(done);
    assertThatThrownBy(() -> inbox.verify("other", 2)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> inbox.verify(queued.requestId(), 3)).isInstanceOf(ProblemException.class);
  }
}
