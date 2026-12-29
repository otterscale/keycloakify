FROM busybox

COPY dist_keycloak/otterscale-theme.jar /otterscale-theme.jar
COPY dist_keycloak/otterscale-group-claim-mapper.jar /otterscale-group-claim-mapper.jar

LABEL maintainer="Chung-Hsuan Tsai <paul_tsai@phison.com>"