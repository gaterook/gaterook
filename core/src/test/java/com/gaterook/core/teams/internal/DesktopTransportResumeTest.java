package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.teams.protocol.TeamsJson;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

class DesktopTransportResumeTest {
  @Test
  void onlyTheAttachedDesktopRunCanWakeThePeers() {
    var transport = new DesktopTransport();
    var wakes = new AtomicInteger();
    var message = TeamsJson.object().put("t", "resumed");
    transport.onResumed(wakes::incrementAndGet);
    try {
      transport.attach("old");
      long reader = transport.attach("current");
      assertThatThrownBy(() -> transport.accept("old", message)).isInstanceOf(IllegalStateException.class);
      assertThatThrownBy(() -> transport.accept("current", message.deepCopy().put("session", "ps_wrong")))
          .isInstanceOf(IllegalArgumentException.class);
      assertThat(wakes).hasValue(0);
      transport.accept("current", message);
      transport.accept("current", message);
      assertThat(wakes).hasValue(1);
      transport.detach(reader);
      assertThatThrownBy(() -> transport.accept("current", message)).isInstanceOf(IllegalStateException.class);
    } finally {
      transport.destroy();
    }
  }
}
