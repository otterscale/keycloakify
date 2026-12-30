package io.otterscale.keycloak;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.introspect.BeanPropertyDefinition;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import java.util.stream.Collectors;
import org.jboss.logging.Logger;
import org.keycloak.models.ClientSessionContext;
import org.keycloak.models.GroupModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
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
import org.keycloak.representations.AccessToken;
import org.keycloak.representations.IDToken;
import org.keycloak.util.JsonSerialization;
import org.keycloak.utils.RoleResolveUtil;

public class GroupClaimMapper extends AbstractOIDCProtocolMapper
        implements OIDCAccessTokenMapper,
                OIDCIDTokenMapper,
                UserInfoTokenMapper,
                TokenIntrospectionTokenMapper {

    private static final Logger LOG = Logger.getLogger(GroupClaimMapper.class);

    private static final String CLAIM_NAME = OIDCAttributeMapperHelper.TOKEN_CLAIM_NAME;
    private static final String ROLE_CLIENT = "role.client";
    private static final String EXCLUDED_GROUP = "excluded.group";

    private static final String CLAIM_NAME_RULE =
            "claim.name must be the name of a top-level claim that Keycloak does not fill in itself,"
                    + " without dots or surrounding spaces";

    private static final Set<String> CLAIMS_OF_TOKENS = claimsOfTokens();

    /** Claims that Keycloak fills in without a property of its token classes for them. */
    private static final Set<String> OTHER_CLAIMS_OF_KEYCLOAK =
            Set.of("act", "active", "address", "client_id", "token_type", "username");

    private static final List<ProviderConfigProperty> CONFIG =
            ProviderConfigurationBuilder.create()
                    .property()
                    .name(CLAIM_NAME)
                    .label(OIDCAttributeMapperHelper.TOKEN_CLAIM_NAME_LABEL)
                    .helpText("Top-level claim to replace, for example groups. Dots are not allowed, and"
                            + " neither are claims that Keycloak fills in itself, such as resource_access.")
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
    public void postInit(KeycloakSessionFactory factory) {
        factory.register(new DirectoryGroupGuard());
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

    /** Keycloak stores some mappers without calling this, so setClaim checks the claim name again. */
    @Override
    public void validateConfig(
            KeycloakSession session,
            RealmModel realm,
            ProtocolMapperContainerModel container,
            ProtocolMapperModel mapper)
            throws ProtocolMapperConfigException {
        if (!isReplaceableClaim(mapper.getConfig().get(CLAIM_NAME))) {
            throw new ProtocolMapperConfigException(CLAIM_NAME_RULE, "otterscaleInvalidClaimName");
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
        if (!isReplaceableClaim(claim)) {
            LOG.warnf(
                    "%s does nothing: claim.name is \"%s\", but %s",
                    describe(mapper, context), claim, CLAIM_NAME_RULE);
            return;
        }
        Set<String> values = new TreeSet<>();
        addGroupIds(userSession, mapper.getConfig().get(EXCLUDED_GROUP), values);
        addRoles(session, context, mapper, values);
        token.getOtherClaims().put(claim, new ArrayList<>(values));
    }

    private static void addGroupIds(UserSessionModel userSession, String excluded, Set<String> ids) {
        String excludedName = excluded == null ? "" : excluded.strip();
        userSession.getUser().getGroupsStream().forEach(group -> {
            List<String> path = new ArrayList<>();
            GroupModel top = group;
            for (GroupModel g = group; g != null; g = g.getParent()) {
                path.add(g.getId());
                top = g;
            }
            if (!top.getName().strip().equals(excludedName)) {
                ids.addAll(path);
            }
        });
    }

    private static void addRoles(
            KeycloakSession session,
            ClientSessionContext context,
            ProtocolMapperModel mapper,
            Set<String> roles) {
        String roleClient = mapper.getConfig().get(ROLE_CLIENT);
        if (!isSet(roleClient)) {
            return;
        }
        RealmModel realm = context.getClientSession().getRealm();
        if (realm.getClientByClientId(roleClient) == null) {
            LOG.warnf(
                    "%s adds no roles: role.client is \"%s\", which does not exist",
                    describe(mapper, context), roleClient);
            return;
        }
        AccessToken.Access access =
                RoleResolveUtil.getResolvedClientRoles(session, context, roleClient, false);
        if (access != null && access.getRoles() != null) {
            roles.addAll(access.getRoles());
        }
    }

    private static String describe(ProtocolMapperModel mapper, ClientSessionContext context) {
        return String.format(
                "Mapper \"%s\", for client \"%s\" of realm \"%s\",",
                mapper.getName(),
                context.getClientSession().getClient().getClientId(),
                context.getClientSession().getRealm().getName());
    }

    private static boolean isReplaceableClaim(String name) {
        return isSet(name)
                && name.equals(name.strip())
                && !name.contains(".")
                && !CLAIMS_OF_TOKENS.contains(name)
                && !OTHER_CLAIMS_OF_KEYCLOAK.contains(name);
    }

    private static Set<String> claimsOfTokens() {
        ObjectMapper json = JsonSerialization.mapper;
        return json
                .getSerializationConfig()
                .introspect(json.constructType(AccessToken.class))
                .findProperties()
                .stream()
                .map(BeanPropertyDefinition::getName)
                .collect(Collectors.toUnmodifiableSet());
    }

    private static boolean isSet(String value) {
        return value != null && !value.isBlank();
    }
}
