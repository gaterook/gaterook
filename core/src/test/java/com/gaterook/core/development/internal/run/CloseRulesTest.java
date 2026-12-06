package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.run.CloseRules.Verdict;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

class CloseRulesTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  private static JsonNode merge(String json) {
    return JSON.readTree(json.replace('\'', '"'));
  }

  private static JsonNode one(String pull) {
    return merge("{'via':'cli','pulls':[" + pull + "]}");
  }

  @Test
  void anOpenPullRequestIsFollowedWhileItsCiRunsOrPassedAndNothingIsAskedOfThePerson() {
    for (String ci : new String[] {"passed", "pending", "none", "unknown"}) {
      Verdict v = CloseRules.verdict(one("{'number':42,'state':'open','ci':'" + ci + "'}"));
      assertThat(v.state()).as(ci).isEqualTo(CloseRules.FOLLOWING);
      assertThat(v.waiting()).as(ci).isNull();
      assertThat(v.failure()).as(ci).isNull();
    }
    // One that nobody opened yet, from the compare page or by the agent, is waited for the same way.
    assertThat(CloseRules.verdict(one("{'number':0,'state':null}")).state()).isEqualTo(CloseRules.FOLLOWING);
    assertThat(CloseRules.verdict(merge("{'pulls':[]}")).state()).isEqualTo(CloseRules.FOLLOWING);
  }

  @Test
  void theWorkIsMergedOnceEveryPullRequestIsAndCiAfterItDidntFail() {
    for (String main : new String[] {"passed", "none", "unknown"}) {
      Verdict v = CloseRules.verdict(one("{'number':42,'state':'merged','ci':'passed','mainCi':'" + main + "'}"));
      assertThat(v).as(main).isEqualTo(new Verdict(CloseRules.MERGED, null, null));
    }
    // CI on the branch it went into still runs: Close waits for it.
    assertThat(CloseRules.verdict(one("{'number':42,'state':'merged','mainCi':'pending'}")).state())
        .isEqualTo(CloseRules.FOLLOWING);
    // One of two merged is not the work merged.
    assertThat(CloseRules.verdict(merge("{'pulls':[{'number':42,'state':'merged','mainCi':'passed'},"
        + "{'number':7,'state':'open','ci':'passed'}]}")).state()).isEqualTo(CloseRules.FOLLOWING);
  }

  @Test
  void theWorkTheyMarkedMergedOrGateRookMergedOnThisComputerIsMerged() {
    assertThat(CloseRules.verdict(merge("{'via':'marked','pulls':[{'number':42,'state':'open'}]}")).state())
        .isEqualTo(CloseRules.MERGED);
    assertThat(CloseRules.verdict(merge("{'via':'local','pulls':[]}")).state()).isEqualTo(CloseRules.MERGED);
  }

  @Test
  void aPullRequestClosedWithoutAMergeOrFailedCiFailsCloseForThePersonToDecide() {
    assertThat(CloseRules.verdict(one("{'number':42,'state':'closed','ci':'passed'}"))).isEqualTo(
        new Verdict(CloseRules.FAILED, CloseRules.WAIT_FAILED, "Pull request #42 was closed without a merge."));
    assertThat(CloseRules.verdict(one("{'number':42,'state':'open','ci':'failed'}"))).isEqualTo(
        new Verdict(CloseRules.FAILED, CloseRules.WAIT_FAILED, "CI failed on pull request #42."));
    assertThat(CloseRules.verdict(one("{'number':42,'state':'merged','base':'main','ci':'passed',"
        + "'mainCi':'failed'}")).failure()).isEqualTo("CI failed on main after pull request #42 was merged.");
    // With several repositories each is named with its folder.
    assertThat(CloseRules.verdict(merge("{'pulls':[{'number':42,'state':'merged','mainCi':'passed',"
        + "'folder':'~/code/shop'},{'number':42,'state':'open','ci':'failed','folder':'~/code/web'}]}")).failure())
        .isEqualTo("CI failed on pull request #42 in ~/code/web.");
    // CI that failed on a pull request merged anyway is no failure of Close.
    assertThat(CloseRules.verdict(one("{'number':42,'state':'merged','ci':'failed','mainCi':'passed'}")).state())
        .isEqualTo(CloseRules.MERGED);
  }

  @Test
  void whenGateRookCantReadThePullRequestsThePersonMarksTheMerge() {
    // No way to read them at all: at once.
    Verdict none = CloseRules.verdict(merge("{'unreadable':true,'pulls':[{'number':42,'state':null}]}"));
    assertThat(none).isEqualTo(new Verdict(CloseRules.FOLLOWING, CloseRules.WAIT_MERGE, null));
    // A way that failed: only after several reads in a row, since one may fail for a moment.
    String failing = "{'problem':'offline','failures':%d,'pulls':[{'number':42,'state':'open','ci':'passed'}]}";
    assertThat(CloseRules.verdict(merge(failing.formatted(CloseRules.READS - 1))).waiting()).isNull();
    assertThat(CloseRules.verdict(merge(failing.formatted(CloseRules.READS))).waiting())
        .isEqualTo(CloseRules.WAIT_MERGE);
    // What GateRook read last still decides: a failure it saw before stays a failure.
    assertThat(CloseRules.verdict(merge("{'failures':5,'pulls':[{'number':42,'state':'closed'}]}")).waiting())
        .isEqualTo(CloseRules.WAIT_FAILED);
  }
}
