package io.otterscale.keycloak;

import jakarta.enterprise.context.ContextNotActiveException;
import jakarta.ws.rs.core.Response.Status;
import java.util.List;
import java.util.Objects;
import java.util.regex.Matcher;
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

final class DirectoryGroupGuard implements ProviderEventListener {

    private static final List<String> DN_ATTRIBUTES = List.of("distinguishedName", "entryDN");

    private static final String OBJECT_GUID_IN_BASE64 = "[0-9A-Za-z+/]{22}==";
    private static final String ENTRY_UUID =
            "[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}";
    private static final Pattern IDENTIFIER_OR_PATH_TO_ONE =
            Pattern.compile("(.*/)?(" + OBJECT_GUID_IN_BASE64 + "|" + ENTRY_UUID + ")");

    private static final String CLEANUP_MARK = "missing-since";
    private static final String CLEANUP_PARENT_PATH = "/otterscale-group-check/";

    private static final Pattern ADMIN_PATH = Pattern.compile("/admin/realms/[^/]+/(.*?)/?");
    private static final String CHANGES_GROUPS = "(POST|PUT|DELETE) groups(/.*)?";
    private static final String CREATES_USER = "POST users";
    private static final String ADDS_USER_TO_GROUP = "PUT users/[^/]+/groups/[^/]+";

    @Override
    public void onEvent(ProviderEvent event) {
        if (event instanceof GroupPathChangeEvent change) {
            // The group already has its new name. Keycloak can be set to write a slash in a name as ~/.
            String previousPath = change.getPreviousPath().replace("~/", "/");
            refuse(change, previousPath, CHANGES_GROUPS, "Rename or move it there.");
        } else if (event instanceof GroupMemberJoinEvent join) {
            String requests =
                    isDefaultGroup(join)
                            ? ADDS_USER_TO_GROUP
                            : ADDS_USER_TO_GROUP + "|" + CREATES_USER;
            refuse(join, join.getGroup().getName(), requests, "Add members to it there.");
        } else if (event instanceof GroupRemovedEvent removal && !isForCleanup(removal.getGroup())) {
            refuse(
                    removal,
                    removal.getGroup().getName(),
                    CHANGES_GROUPS,
                    "Delete it there. If Keycloak no longer gets it from there, give it the attribute "
                            + CLEANUP_MARK
                            + " first.");
        }
    }

    private static void refuse(GroupEvent event, String name, String requests, String instead) {
        if (!IDENTIFIER_OR_PATH_TO_ONE.matcher(name).matches()) {
            return;
        }
        String dn =
                DN_ATTRIBUTES.stream()
                        .map(event.getGroup()::getFirstAttribute)
                        .filter(Objects::nonNull)
                        .findFirst()
                        .orElse(null);
        if (dn != null && adminRequest(event.getKeycloakSession()).matches(requests)) {
            throw ErrorResponse.error(
                    "The group " + dn + " comes from AD or LDAP. " + instead, Status.BAD_REQUEST);
        }
    }

    private static boolean isDefaultGroup(GroupMemberJoinEvent join) {
        String id = join.getGroup().getId();
        return join.getRealm().getDefaultGroupsStream().anyMatch(group -> group.getId().equals(id));
    }

    private static boolean isForCleanup(GroupModel group) {
        return group.getFirstAttribute(CLEANUP_MARK) != null
                || KeycloakModelUtils.buildGroupPath(group).startsWith(CLEANUP_PARENT_PATH);
    }

    /** Such as "PUT groups/id", or nothing when no administrator asked for what happens. */
    private static String adminRequest(KeycloakSession session) {
        HttpRequest request;
        try {
            request = session.getContext().getHttpRequest();
        } catch (ContextNotActiveException noRequest) {
            return "";
        }
        Matcher path = ADMIN_PATH.matcher(request.getUri().getPath());
        return path.matches() ? request.getHttpMethod() + " " + path.group(1) : "";
    }
}
