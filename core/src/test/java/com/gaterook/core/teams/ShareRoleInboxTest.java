package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.core.platform.DesktopActionNotice;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class ShareRoleInboxTest {

  @Test
  void aPendingPromotionNotifiesItsOwnerOnceAndClearsWhenResolved() {
    Teams teams = mock(Teams.class);
    var account = new Teams.Account("creator", "test", "creator@example.org", "Creator", null, "signed-in", null, null, false);
    when(teams.status()).thenReturn(new Teams.Status(List.of(), account, new Teams.ThisDevice("desktop", null, "test"), null, true, true));
    Organizations orgs = mock(Organizations.class);
    Organizations.Org org = mock(Organizations.Org.class);
    String orgId = "organization";
    when(org.id()).thenReturn(orgId);
    when(org.role()).thenReturn("admin");
    when(org.followed()).thenReturn(true);
    when(org.key()).thenReturn(mock(Organizations.Key.class));
    when(org.key().signsHere()).thenReturn(true);
    when(orgs.list()).thenReturn(List.of(org));
    Proxies proxies = mock(Proxies.class);
    when(proxies.designation(org.id())).thenReturn(mock(Proxies.Designation.class));
    var roles = mock(ShareRoleRequests.class);
    var request = new ShareRoleRequests.Request("request1", org.id(), "share", "person@example.org", "host", 1,
        "pending", "admin@example.org", "Administrator", "Reports");
    when(roles.forOwner(org.id())).thenReturn(List.of(request));
    var notices = new ArrayList<DesktopActionNotice>();
    Shares shares = mock(Shares.class);
    var root = mock(Shares.Share.class);
    when(root.id()).thenReturn("share");
    when(root.root()).thenReturn("share");
    when(root.revision()).thenReturn(1L);
    when(root.org()).thenReturn(orgId);
    when(root.state()).thenReturn("active");
    when(root.expiresAt()).thenReturn(java.time.Instant.now().plusSeconds(3600));
    when(shares.list()).thenReturn(List.of(root));
    TeamInbox inbox = new TeamInbox(teams, shares, orgs, proxies, mock(ReceivedShares.class), roles,
        Clock.systemUTC(), event -> notices.add((DesktopActionNotice) event));

    assertThat(inbox.inbox(true).roleRequests()).containsExactly(request);
    assertThat(inbox.inbox(true).count()).isOne();
    assertThat(notices).singleElement().satisfies(n -> {
      assertThat(n.id()).isEqualTo("teams-inbox");
      assertThat(n.route()).isEqualTo("/teams");
      assertThat(n.title()).isNotBlank();
    });
    when(roles.forOwner(org.id())).thenReturn(List.of());
    inbox.invalidate();
    assertThat(inbox.inbox(true).count()).isZero();
    assertThat(notices).hasSize(2);
    assertThat(notices.getLast().title()).isNull();
  }
}
