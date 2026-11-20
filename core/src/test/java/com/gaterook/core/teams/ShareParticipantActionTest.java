package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.teams.protocol.Distribution;
import java.util.List;
import org.junit.jupiter.api.Test;

class ShareParticipantActionTest {
  private static final String SHARE = "sh_AAAAAAAAAAAAAAAAAAAAAA";
  private static final String SAM = "sam@company.example";
  private static final String JO = "jo@company.example";

  @Test
  void theSystemPromptNamesTheMemberAndCredentialTransferAndBindsBothToTheCurrentRevision() {
    Shares shares = mock(Shares.class);
    Shares.Share offered = mock(Shares.Share.class);
    when(shares.list()).thenReturn(List.of(offered));
    when(offered.id()).thenReturn(SHARE);
    when(offered.root()).thenReturn(SHARE);
    when(offered.title()).thenReturn("Stage logs");
    when(offered.audience()).thenReturn(new Distribution.Audience("people", List.of(), List.of(SAM, JO)));
    when(offered.participants()).thenReturn(List.of(new Distribution.Participant(SAM, "client"),
        new Distribution.Participant(JO, "client")));
    when(offered.revision()).thenReturn(3L);
    TeamActions actions = new TeamActions(null, shares, null, null, null);
    TeamActions.Action addHost = role(SAM, "host", 3L);
    TeamActions.Described shown = actions.describe(addHost);
    assertThat(shown.text()).contains(SAM, "Stage logs", "host", "sealed copy", "credentials");
    assertThatThrownBy(() -> actions.run(role(JO, "host", 3L), shown.confirmed()))
        .isInstanceOf(ProblemException.class).hasMessageContaining("confirm");
    verify(shares, never()).participant(SHARE, JO, "host", 3);
    actions.run(addHost, shown.confirmed());
    verify(shares).participant(SHARE, SAM, "host", 3);
    when(offered.revision()).thenReturn(0L);
    assertThat(actions.describe(role(SAM, "host", 0L)).text()).contains(SAM, "host");
    when(offered.revision()).thenReturn(4L);
    assertThatThrownBy(() -> actions.run(addHost, shown.confirmed()))
        .isInstanceOf(ProblemException.class).hasMessageContaining("current");
  }

  @Test
  void aRemoteAdministratorConfirmsTheCurrentOwnerMemberAndRoleWithTheSignedRevision() {
    var roles = mock(ShareRoleRequests.class);
    var root = mock(ShareRoleRequests.Managed.class);
    var org = mock(Organizations.Org.class);
    var organizations = mock(Organizations.class);
    when(organizations.get("org")).thenReturn(org);
    when(org.name()).thenReturn("Engineers");
    when(roles.describe("org", SHARE)).thenReturn(root);
    when(roles.reviewHead("org")).thenReturn("reviewed-head");
    when(root.id()).thenReturn(SHARE);
    when(root.title()).thenReturn("Stage logs");
    when(root.owner()).thenReturn(JO);
    when(root.ownerDevice()).thenReturn("owner-key");
    when(root.revision()).thenReturn(2L);
    when(root.participants()).thenReturn(List.of(new Distribution.Participant(SAM, "client"), new Distribution.Participant(JO, "host")));
    var actions = new TeamActions(null, null, null, organizations, roles);
    var proposal = new TeamActions.Action("org-share-participant", SHARE, null, "org", null, null, null, null, null, null,
        SAM, "host", 2L);
    var prompt = actions.describe(proposal);
    assertThat(prompt.text()).contains("request", "Engineers", "Stage logs", JO, SAM, "client", "host", "credentials");
    when(root.ownerDevice()).thenReturn("new-owner-key");
    assertThatThrownBy(() -> actions.run(proposal, prompt.confirmed())).isInstanceOf(ProblemException.class);
    verify(roles, never()).submitConfirmed("org", SHARE, SAM, "host", 2L, 0L, "reviewed-head");
    actions.run(proposal, actions.describe(proposal).confirmed());
    verify(roles).submitConfirmed("org", SHARE, SAM, "host", 2L, 0L, "reviewed-head");
    when(org.followed()).thenReturn(true);
    when(org.hostApproval()).thenReturn("admins");
    var ownerOnly = actions.describe(proposal);
    assertThat(ownerOnly.text()).contains("request", JO).doesNotContain("while the owner is offline");
    when(root.hostExchange()).thenReturn(true);
    assertThatThrownBy(() -> actions.run(proposal, ownerOnly.confirmed())).isInstanceOf(ProblemException.class);
    var delegate = actions.describe(proposal);
    assertThat(delegate.text()).contains("authorize", "offline", "signed credential");
    when(root.assignmentRevision()).thenReturn(1L);
    assertThatThrownBy(() -> actions.run(proposal, delegate.confirmed())).isInstanceOf(ProblemException.class);
    var enrolled = actions.describe(proposal);
    when(roles.reviewHead("org")).thenReturn("new-head");
    assertThatThrownBy(() -> actions.run(proposal, enrolled.confirmed())).isInstanceOf(ProblemException.class);
    actions.run(proposal, actions.describe(proposal).confirmed());
    verify(roles).submitConfirmed("org", SHARE, SAM, "host", 2L, 1L, "new-head");
  }

  @Test
  void theSourceConfirmsTheSignedRequestAndCurrentRosterBeforeGrantingHostAccess() {
    String requestId = "AbCD012345678901234567";
    var roles = mock(ShareRoleRequests.class);
    var root = mock(ShareRoleRequests.Managed.class);
    var request = mock(ShareRoleRequests.Request.class);
    var orgs = mock(Organizations.class);
    var org = mock(Organizations.Org.class);
    when(roles.get("org", requestId)).thenReturn(request);
    when(request.id()).thenReturn(requestId);
    when(request.org()).thenReturn("org");
    when(request.root()).thenReturn(SHARE);
    when(request.address()).thenReturn(SAM);
    when(request.role()).thenReturn("host");
    when(request.state()).thenReturn("pending");
    when(request.revision()).thenReturn(3L);
    when(request.requester()).thenReturn("administrator@company.example");
    when(orgs.get("org")).thenReturn(org);
    when(org.name()).thenReturn("Engineers");
    when(roles.describe("org", SHARE)).thenReturn(root);
    when(root.id()).thenReturn(SHARE);
    when(root.title()).thenReturn("Logs");
    when(root.revision()).thenReturn(3L);
    when(root.ownedHere()).thenReturn(true);
    when(root.participants()).thenReturn(List.of(new Distribution.Participant(SAM, "client"), new Distribution.Participant(JO, "host")));
    var actions = new TeamActions(null, null, null, orgs, roles);
    var approve = new TeamActions.Action("share-role-approve", null, requestId, "org", null, null, null, null, null);
    var shown = actions.describe(approve);
    assertThat(shown.text()).contains("approve", "administrator@company.example", "Engineers", "Logs", SAM, "credentials");
    when(root.revision()).thenReturn(4L);
    assertThatThrownBy(() -> actions.run(approve, shown.confirmed())).isInstanceOf(ProblemException.class);
    verify(roles, never()).approve("org", requestId);
    when(root.revision()).thenReturn(3L);
    actions.run(approve, shown.confirmed());
    verify(roles).approve("org", requestId);
    when(request.state()).thenReturn("declined");
    assertThatThrownBy(() -> actions.describe(approve)).isInstanceOf(ProblemException.class);
  }

  @Test
  void malformedFieldsAreRejectedBeforeReadingTheShare() {
    TeamActions actions = new TeamActions(null, null, null, null, null);
    assertThatThrownBy(() -> actions.describe(role(SAM, "admin", 1L))).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> actions.describe(role(SAM, "host", null))).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> actions.describe(role("unaddressed", "host", 1L))).isInstanceOf(ProblemException.class);
  }

  private static TeamActions.Action role(String address, String role, Long revision) {
    return new TeamActions.Action("share-participant", SHARE, null, null, null, null, null, null, null, null,
        address, role, revision);
  }
}
