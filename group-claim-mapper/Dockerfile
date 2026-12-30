FROM quay.io/keycloak/keycloak:26.8.2 AS keycloak

FROM eclipse-temurin:21.0.13.1_2-jdk AS build
COPY --from=keycloak /opt/keycloak/lib/lib /keycloak
COPY src/main /src
RUN javac -Xlint:deprecation,removal,unchecked -Werror -cp "/keycloak/main/*:/keycloak/boot/*" -d /classes $(find /src/java -name "*.java") \
    && jar --create --file /otterscale-group-claim-mapper.jar --date=2020-01-01T00:00:00Z \
        -C /classes . -C /src/resources .

FROM keycloak AS test
COPY --from=build /otterscale-group-claim-mapper.jar /opt/keycloak/providers/

FROM scratch
COPY --from=build /otterscale-group-claim-mapper.jar /
