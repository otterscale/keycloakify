package io.otterscale.keycloak;

import jakarta.enterprise.context.ContextNotActiveException;
import jakarta.ws.rs.core.Response.Status;
import java.util.List;
import java.util.Objects;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.keycloak.http.HttpRequest;
import org.keycloak.models.GroupModel;
import org.keycloak.models.GroupModel.GroupEvent;
import org.keycloak.models.GroupModel.GroupMemberJoinEvent;
import org.keycloak.models.GroupModel.GroupPathChangeEvent;
import org.keycloak.models.GroupModel.GroupRemovedEvent;
import org.keycloak.models.GroupModel.GroupUpdatedEvent;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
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

    private static final Pattern ADMIN_PATH = Pattern.compile("/admin/realms/[^/]+?(?:/(.*?))?/?");
    private static final String RENAMES_OR_MOVES_GROUP = "(POST|PUT) groups(/.*)?";
    private static final String CREATES_USER = "POST users";
    private static final String ADDS_USER_TO_GROUP = "PUT users/[^/]+/groups/[^/]+";

    // Saving a realm sends its default groups too, with ui-ext in the admin console.
    private static final String SETS_DEFAULT_GROUPS = "PUT (ui-ext|default-groups/[^/]+)?";

    private static final String MOVES_GROUP_INTO_ANOTHER = "POST groups/[^/]+/children";

    @Override
    public void onEvent(ProviderEvent event) {
        if (event instanceof GroupPathChangeEvent change) {
            // The group already has its new name. Keycloak can be set to write a slash in a name as ~/.
            String previousPath = change.getPreviousPath().replace("~/", "/");
            refuse(
                    change,
                    change.getGroup(),
                    previousPath,
                    RENAMES_OR_MOVES_GROUP,
                    "Rename or move it there.");
            refuseInside(change, MOVES_GROUP_INTO_ANOTHER, "do not move a group into it.");
        } else if (event instanceof GroupMemberJoinEvent join) {
            GroupModel group = join.getGroup();
            String requests =
                    isDefaultGroup(join)
                            ? ADDS_USER_TO_GROUP
                            : ADDS_USER_TO_GROUP + "|" + CREATES_USER;
            refuse(join, group, group.getName(), requests, "Add members to it there.");
            refuseInside(join, requests, "add them in AD or LDAP instead.");
        } else if (event instanceof GroupUpdatedEvent update && isNewDefaultGroup(update)) {
            GroupModel group = update.getGroup();
            String instead = "do not make it a default group.";
            refuse(
                    update,
                    group,
                    group.getName(),
                    SETS_DEFAULT_GROUPS,
                    "Every new user would get its access, so " + instead);
            refuseInside(update, SETS_DEFAULT_GROUPS, instead);
        } else if (event instanceof GroupRemovedEvent removal && !isForCleanup(removal.getGroup())) {
            GroupModel group = removal.getGroup();
            refuse(
                    removal,
                    group,
                    group.getName(),
                    deletesGroupOrParent(group),
                    "Delete it there if nobody uses it any more."
                            + " If only this copy in Keycloak is left over, give it the attribute "
                            + CLEANUP_MARK
                            + " first.");
        }
    }

    private static void refuseInside(GroupEvent event, String requests, String instead) {
        for (GroupModel parent = event.getGroup().getParent();
                parent != null;
                parent = parent.getParent()) {
            refuse(
                    event,
                    parent,
                    parent.getName(),
                    requests,
                    "Members of a group inside it get its access too, so " + instead);
        }
    }

    private static void refuse(
            GroupEvent event, GroupModel group, String name, String requests, String instead) {
        if (!IDENTIFIER_OR_PATH_TO_ONE.matcher(name).matches()) {
            return;
        }
        String dn =
                DN_ATTRIBUTES.stream()
                        .map(group::getFirstAttribute)
                        .filter(Objects::nonNull)
                        .findFirst()
                        .orElse(null);
        if (dn != null && adminRequest(event.getKeycloakSession()).matches(requests)) {
            throw ErrorResponse.error(
                    "The group " + dn + " comes from AD or LDAP. " + instead, Status.BAD_REQUEST);
        }
    }

    // Keycloak can sync during any request, and then deletes groups that are gone from the directory.
    private static String deletesGroupOrParent(GroupModel group) {
        return Stream.iterate(group, Objects::nonNull, GroupModel::getParent)
                .map(each -> "DELETE groups/" + Pattern.quote(each.getId()))
                .collect(Collectors.joining("|"));
    }

    private static boolean isDefaultGroup(GroupMemberJoinEvent join) {
        return isDefaultGroup(join.getRealm(), join.getGroup());
    }

    private static boolean isDefaultGroup(RealmModel realm, GroupModel group) {
        return realm.getDefaultGroupsStream().anyMatch(each -> each.getId().equals(group.getId()));
    }

    private static boolean isNewDefaultGroup(GroupUpdatedEvent update) {
        KeycloakSession session = update.getKeycloakSession();
        // A new attribute is such an event too, also of a group that arrives from the directory.
        if (!adminRequest(session).matches(SETS_DEFAULT_GROUPS)
                || !isDefaultGroup(update.getRealm(), update.getGroup())) {
            return false;
        }
        // Saving a realm removes all default groups and adds them again. Only another transaction
        // still sees the ones from before, which must not stop the realm from being saved.
        return !KeycloakModelUtils.runJobInTransactionWithResult(
                session.getKeycloakSessionFactory(),
                before ->
                        isDefaultGroup(
                                before.realms().getRealm(update.getRealm().getId()),
                                update.getGroup()));
    }

    private static boolean isForCleanup(GroupModel group) {
        return group.getFirstAttribute(CLEANUP_MARK) != null
                || KeycloakModelUtils.buildGroupPath(group).startsWith(CLEANUP_PARENT_PATH);
    }

    private static String adminRequest(KeycloakSession session) {
        HttpRequest request;
        try {
            request = session.getContext().getHttpRequest();
        } catch (ContextNotActiveException noRequest) {
            return "";
        }
        Matcher path = ADMIN_PATH.matcher(request.getUri().getPath());
        return path.matches()
                ? request.getHttpMethod() + " " + Objects.requireNonNullElse(path.group(1), "")
                : "";
    }
}
