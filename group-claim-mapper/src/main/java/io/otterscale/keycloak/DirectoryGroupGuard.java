package io.otterscale.keycloak;

import jakarta.enterprise.context.ContextNotActiveException;
import jakarta.ws.rs.core.Response.Status;
import java.util.List;
import java.util.Objects;
import java.util.regex.Pattern;
import org.keycloak.http.HttpRequest;
import org.keycloak.models.GroupModel;
import org.keycloak.models.GroupModel.GroupEvent;
import org.keycloak.models.GroupModel.GroupMemberJoinEvent;
import org.keycloak.models.GroupModel.GroupPathChangeEvent;
import org.keycloak.models.GroupModel.GroupRemovedEvent;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.utils.KeycloakModelUtils;
import org.keycloak.provider.ProviderEvent;
import org.keycloak.provider.ProviderEventListener;
import org.keycloak.services.ErrorResponse;

/**
 * Refuses what an administrator changes in Keycloak about a group of an AD or LDAP server. The
 * change does not reach the server, and the access given to the group no longer fits its members.
 */
final class DirectoryGroupGuard implements ProviderEventListener {

    private static final List<String> DN_ATTRIBUTES = List.of("distinguishedName", "entryDN");

    /** An objectGUID in base64, which can have slashes, or an entryUUID, also at the end of a path. */
    private static final Pattern IDENTIFIER =
            Pattern.compile(
                    "(.*/)?([0-9A-Za-z+/]{22}==|[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})");

    @Override
    public void onEvent(ProviderEvent event) {
        if (event instanceof GroupPathChangeEvent change) {
            // The group already has its new name. Keycloak can be set to write a slash in a name as ~/.
            String previousPath = change.getPreviousPath().replace("~/", "/");
            refuse(change, previousPath, "groups", "Rename or move it there.");
        } else if (event instanceof GroupMemberJoinEvent join) {
            refuse(join, join.getGroup().getName(), "users", "Add members to it there.");
        } else if (event instanceof GroupRemovedEvent removal && !isLeftover(removal.getGroup())) {
            refuse(removal, removal.getGroup().getName(), "groups", "Delete it there.");
        }
    }

    /** Leaves the request for last: a sync has none, and a login or an import has another one. */
    private static void refuse(GroupEvent event, String name, String resource, String instead) {
        if (!IDENTIFIER.matcher(name).matches()) {
            return;
        }
        String dn =
                DN_ATTRIBUTES.stream()
                        .map(event.getGroup()::getFirstAttribute)
                        .filter(Objects::nonNull)
                        .findFirst()
                        .orElse(null);
        if (dn != null && isAdminChanging(resource, event.getKeycloakSession())) {
            throw ErrorResponse.error(
                    "The group " + dn + " comes from AD or LDAP. " + instead, Status.BAD_REQUEST);
        }
    }

    /** Whether the group is one that a cleanup of groups that are gone from the server deletes. */
    private static boolean isLeftover(GroupModel group) {
        return group.getFirstAttribute("missing-since") != null
                || KeycloakModelUtils.buildGroupPath(group).startsWith("/otterscale-group-check/");
    }

    /** A request about users can make Keycloak sync groups, so that is no change of the groups. */
    private static boolean isAdminChanging(String resource, KeycloakSession session) {
        HttpRequest request;
        try {
            request = session.getContext().getHttpRequest();
        } catch (ContextNotActiveException e) {
            return false;
        }
        String path = request.getUri().getPath();
        return !request.getHttpMethod().equals("GET")
                && path.matches("/admin/realms/[^/]+/" + resource + "(/.*)?");
    }
}
