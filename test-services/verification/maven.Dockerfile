FROM maven:3.9-eclipse-temurin-25 AS dependencies
WORKDIR /src
COPY . .
RUN mvn -B -ntp -pl core -am -Dmaven.repo.local=/opt/gaterook-m2/repository \
    -Dtest=PipelineRulesTest -Dit.test=RunStagesIT#inARunThatAsksBeforeACommandTheTestsCheckReadsInPlanOnly \
    -Dsurefire.failIfNoSpecifiedTests=false -Dfailsafe.failIfNoSpecifiedTests=false verify
FROM maven:3.9-eclipse-temurin-25
COPY --from=dependencies /opt/gaterook-m2 /opt/gaterook-m2
