package io.otterscale.keycloak;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import org.jboss.logging.Logger;
import org.keycloak.models.ClientModel;
import org.keycloak.models.ClientSessionContext;
import org.keycloak.models.GroupModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.ProtocolMapperContainerModel;
import org.keycloak.models.ProtocolMapperModel;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserSessionModel;
import org.keycloak.protocol.ProtocolMapperConfigException;
import org.keycloak.protocol.oidc.mappers.AbstractOIDCProtocolMapper;
import org.keycloak.protocol.oidc.mappers.OIDCAccessTokenMapper;
import org.keycloak.protocol.oidc.mappers.OIDCAttributeMapperHelper;
import org.keycloak.protocol.oidc.mappers.OIDCIDTokenMapper;
import org.keycloak.protocol.oidc.mappers.TokenIntrospectionTokenMapper;
import org.keycloak.protocol.oidc.mappers.UserInfoTokenMapper;
import org.keycloak.provider.ProviderConfigProperty;
import org.keycloak.provider.ProviderConfigurationBuilder;
import org.keycloak.representations.IDToken;

/**
 * Replaces one token claim with the ids of the user's groups and of all their parents, plus the
 * roles of one client.
 *
 * <p>The claim decides who has access, so nothing another mapper wrote to it may survive: a group
 * name is free text, and could be the id of another group or the name of a role.
 */
public class GroupClaimMapper extends AbstractOIDCProtocolMapper
        implements OIDCAccessTokenMapper,
                OIDCIDTokenMapper,
                UserInfoTokenMapper,
                TokenIntrospectionTokenMapper {

    private static final Logger LOG = Logger.getLogger(GroupClaimMapper.class);

    private static final String CLAIM_NAME = OIDCAttributeMapperHelper.TOKEN_CLAIM_NAME;
    private static final String ROLE_CLIENT = "role.client";
    private static final String EXCLUDED_GROUP = "excluded.group";

    private static final List<ProviderConfigProperty> CONFIG =
            ProviderConfigurationBuilder.create()
                    .property()
                    .name(CLAIM_NAME)
                    .label(OIDCAttributeMapperHelper.TOKEN_CLAIM_NAME_LABEL)
                    .helpText("Top-level claim to replace, for example groups. Dots are not allowed.")
                    .type(ProviderConfigProperty.STRING_TYPE)
                    .required(true)
                    .add()
                    .property()
                    .name(ROLE_CLIENT)
                    .label("Role client")
                    .helpText("Client whose roles are added to the claim. Empty adds no roles.")
                    .type(ProviderConfigProperty.CLIENT_LIST_TYPE)
                    .add()
                    .property()
                    .name(EXCLUDED_GROUP)
                    .label("Excluded group")
                    .helpText("Name of a top-level group to skip, with every group below it.")
                    .type(ProviderConfigProperty.STRING_TYPE)
                    .add()
                    .build();

    static {
        OIDCAttributeMapperHelper.addIncludeInTokensConfig(CONFIG, GroupClaimMapper.class);
    }

    @Override
    public String getId() {
        return "otterscale-group-claim-mapper";
    }

    @Override
    public String getDisplayType() {
        return "Group IDs and Client Roles";
    }

    @Override
    public String getDisplayCategory() {
        return TOKEN_MAPPER_CATEGORY;
    }

    @Override
    public String getHelpText() {
        return "Replace a claim with the ids of the user's groups and their parents, plus the roles"
                + " of one client. Whatever other mappers wrote to the claim is removed.";
    }

    @Override
    public List<ProviderConfigProperty> getConfigProperties() {
        return CONFIG;
    }

    /** Keycloak runs mappers from the lowest priority to the highest, so this one runs last. */
    @Override
    public int getPriority() {
        return Integer.MAX_VALUE;
    }

    /** Keycloak calls this from the admin API only. A realm import can bring any configuration. */
    @Override
    public void validateConfig(
            KeycloakSession session,
            RealmModel realm,
            ProtocolMapperContainerModel container,
            ProtocolMapperModel mapper)
            throws ProtocolMapperConfigException {
        if (!isTopLevelClaim(mapper.getConfig().get(CLAIM_NAME))) {
            throw new ProtocolMapperConfigException(
                    "claim.name must be the name of a top-level claim, without dots",
                    "otterscaleInvalidClaimName");
        }
        String roleClient = mapper.getConfig().get(ROLE_CLIENT);
        if (isSet(roleClient) && realm.getClientByClientId(roleClient) == null) {
            throw new ProtocolMapperConfigException(
                    "role.client must be the client ID of an existing client",
                    "otterscaleInvalidRoleClient");
        }
    }

    @Override
    protected void setClaim(
            IDToken token,
            ProtocolMapperModel mapper,
            UserSessionModel userSession,
            KeycloakSession session,
            ClientSessionContext context) {
        String claim = mapper.getConfig().get(CLAIM_NAME);
        if (!isTopLevelClaim(claim)) {
            LOG.warnf("Mapper %s does nothing: claim.name is missing or has a dot", mapper.getName());
            return;
        }
        Set<String> values = new TreeSet<>();
        addGroupIds(userSession, mapper.getConfig().get(EXCLUDED_GROUP), values);
        addRoles(userSession.getRealm(), context, mapper, values);
        token.getOtherClaims().put(claim, new ArrayList<>(values));
    }

    private static void addGroupIds(UserSessionModel userSession, String excluded, Set<String> ids) {
        userSession.getUser().getGroupsStream().forEach(group -> {
            List<String> path = new ArrayList<>();
            GroupModel top = group;
            for (GroupModel g = group; g != null; g = g.getParent()) {
                path.add(g.getId());
                top = g;
            }
            if (!top.getName().equals(excluded)) {
                ids.addAll(path);
            }
        });
    }

    private static void addRoles(
            RealmModel realm,
            ClientSessionContext context,
            ProtocolMapperModel mapper,
            Set<String> roles) {
        String roleClient = mapper.getConfig().get(ROLE_CLIENT);
        if (!isSet(roleClient)) {
            return;
        }
        ClientModel client = realm.getClientByClientId(roleClient);
        if (client == null) {
            LOG.warnf("Mapper %s adds no roles: client %s does not exist", mapper.getName(), roleClient);
            return;
        }
        context.getRolesStream()
                .filter(role -> role.isClientRole() && role.getContainerId().equals(client.getId()))
                .forEach(role -> roles.add(role.getName()));
    }

    private static boolean isTopLevelClaim(String name) {
        return isSet(name) && !name.contains(".");
    }

    private static boolean isSet(String value) {
        return value != null && !value.isBlank();
    }
}
