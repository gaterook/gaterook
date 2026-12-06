-- Development: the nine stages a run goes through (brief, plan, plan review, test plan, implementation, checks,
-- findings, hand off, close). development_run_pipeline is a run's place in them: the stages the person turned off, the
-- stage it is on, the risk class its brief gave, the round of checks with the last round allowed before the run
-- stops for the person (round_limit), what the run waits for from the person and, while it plans in Plan only, the
-- mode the person chose for the work (work_mode).
-- development_run_stage keeps what each stage left, once per round; the three checks of a round are three parts of
-- it. Results are masked before they are stored. Both rows are signed: they decide whether a plan waits for the
-- person and what a run may do next, so a row changed outside GateRook is refused. A run started before stages has
-- no pipeline row.
CREATE TABLE development_run_pipeline (
  run_id      VARCHAR(40)  NOT NULL PRIMARY KEY REFERENCES development_run (id) ON DELETE CASCADE,
  stages_off  VARCHAR(200) NOT NULL,
  stage       VARCHAR(16)  NOT NULL,
  risk        VARCHAR(8),
  check_round INT          NOT NULL,
  round_limit INT          NOT NULL,
  waiting     VARCHAR(16),
  work_mode   VARCHAR(16),
  version     BIGINT       NOT NULL,
  mac         BLOB
);

CREATE TABLE development_run_stage (
  run_id      VARCHAR(40)  NOT NULL REFERENCES development_run (id) ON DELETE CASCADE,
  stage       VARCHAR(16)  NOT NULL,
  check_round INT          NOT NULL,
  part        VARCHAR(16)  NOT NULL,
  state       VARCHAR(16)  NOT NULL,
  result      CLOB,
  session_id  VARCHAR(128),
  started_at  TIMESTAMP    NOT NULL,
  ended_at    TIMESTAMP,
  version     BIGINT       NOT NULL,
  mac         BLOB,
  PRIMARY KEY (run_id, stage, check_round, part)
);
