import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const DIRECTORY = fileURLToPath(new URL(".", import.meta.url));
const CONTAINER = "gm-keycloak-test";
const BASE = "http://127.0.0.1:18300";
const REALM = "test";
const PASSWORD = "password";

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const ENGINEERING = id(1);
const PLATFORM = id(2);
const ONCALL = id(3);
const ADMINS = id(4);
const PARTNERS = id(5);
const NAMED_LIKE_EXCLUDED = id(6);
const NAMED_AS_ADMINS_ID = id(7);
const NAMED_AS_ROLE = id(8);
const DASHBOARD = id(100);
const MANY = Array.from({ length: 300 }, (_, i) => id(1000 + i));

const user = (username, { groups = [], ...roles } = {}) => ({
    username,
    enabled: true,
    email: `${username}@example.com`,
    firstName: username,
    lastName: "Test",
    credentials: [{ type: "password", value: PASSWORD }],
    groups,
    ...roles
});

const mapper = (name, protocolMapper, config) => ({
    name,
    protocol: "openid-connect",
    protocolMapper,
    config
});

const SWITCHES = {
    access: "access.token.claim",
    id: "id.token.claim",
    userinfo: "userinfo.token.claim",
    introspection: "introspection.token.claim"
};
const switches = value =>
    Object.fromEntries(Object.values(SWITCHES).map(name => [name, value]));

const groupClaim = (config, name = "group-claim") =>
    mapper(name, "otterscale-group-claim-mapper", {
        "claim.name": "groups",
        "role.client": "dashboard",
        "excluded.group": "sync-check",
        ...switches("true"),
        ...config
    });

const hardcoded = (name = "hardcoded") =>
    mapper(name, "oidc-hardcoded-claim-mapper", {
        "claim.name": "groups",
        "claim.value": "admin",
        "jsonType.label": "String",
        ...switches("true")
    });

const client = (clientId, protocolMappers = [], settings = {}) => ({
    clientId,
    secret: PASSWORD,
    directAccessGrantsEnabled: true,
    ...settings,
    protocolMappers: [
        ...protocolMappers,
        // Lets the client introspect its own tokens.
        mapper("audience", "oidc-audience-mapper", {
            "included.client.audience": clientId,
            "access.token.claim": "true",
            "introspection.token.claim": "true"
        })
    ]
});

const realm = {
    realm: REALM,
    enabled: true,
    roles: {
        realm: [
            { name: "realm-role" },
            {
                name: "composite-role",
                composite: true,
                composites: { client: { dashboard: ["viewer"] } }
            }
        ],
        client: {
            dashboard: [{ name: "admin" }, { name: "viewer" }],
            other: [{ name: "other-role" }],
            disabled: [{ name: "disabled-role" }]
        }
    },
    clientScopeMappings: { dashboard: [{ client: "scoped", roles: ["viewer"] }] },
    groups: [
        {
            id: ENGINEERING,
            name: "engineering",
            subGroups: [
                {
                    id: PLATFORM,
                    name: "platform",
                    subGroups: [{ id: ONCALL, name: "oncall" }]
                }
            ]
        },
        { id: ADMINS, name: "admins", clientRoles: { dashboard: ["admin"] } },
        {
            id: PARTNERS,
            name: "partners",
            subGroups: [
                { id: NAMED_LIKE_EXCLUDED, name: "sync-check" },
                { id: NAMED_AS_ADMINS_ID, name: ADMINS },
                { id: NAMED_AS_ROLE, name: "admin" }
            ]
        },
        {
            id: id(20),
            name: "sync-check",
            subGroups: [
                {
                    id: id(21),
                    name: "engineering",
                    subGroups: [{ id: id(22), name: "platform" }]
                }
            ]
        },
        ...MANY.map((id, i) => ({ id, name: `many-${i}` }))
    ],
    users: [
        user("oncall", { groups: ["/engineering/platform/oncall"] }),
        user("admin", {
            groups: ["/admins", "/engineering"],
            clientRoles: { dashboard: ["viewer"], other: ["other-role"] },
            realmRoles: ["realm-role"]
        }),
        user("partner", {
            groups: [`/partners/${ADMINS}`, "/partners/admin"],
            clientRoles: { other: ["other-role"] },
            realmRoles: ["realm-role"]
        }),
        user("synced", {
            groups: [
                "/engineering",
                "/partners/sync-check",
                "/sync-check",
                "/sync-check/engineering",
                "/sync-check/engineering/platform"
            ]
        }),
        user("nobody", { realmRoles: ["realm-role"] }),
        user("composed", { realmRoles: ["composite-role"] }),
        user("retired", { clientRoles: { disabled: ["disabled-role"] } }),
        user("many", { groups: MANY.map((_, i) => `/many-${i}`) })
    ],
    // A realm import does not validate mappers, so these can exist.
    clients: [
        { ...client("dashboard"), id: DASHBOARD },
        client("other"),
        client("disabled", [], { enabled: false }),
        client("scoped", [groupClaim()], { fullScopeAllowed: false }),
        client("imported-without-claim-name", [
            groupClaim({ "claim.name": undefined }, "broken")
        ]),
        client("imported-with-dotted-claim-name", [
            groupClaim({ "claim.name": "access.groups" }, "broken")
        ]),
        client("imported-with-claim-of-keycloak", [
            groupClaim({ "claim.name": "resource_access" }, "broken")
        ]),
        client("imported-with-unknown-role-client", [
            groupClaim({ "role.client": "gone" }, "broken")
        ])
    ]
};

const docker = (...args) => execFileSync("docker", args, { stdio: "inherit" });

const logs = () => {
    const { stdout, stderr } = spawnSync("docker", ["logs", CONTAINER], {
        encoding: "utf8"
    });
    return stdout + stderr;
};

async function logged(pattern, deadline = Date.now() + 10_000) {
    while (!pattern.test(logs())) {
        assert.ok(Date.now() < deadline, `${pattern} is not in the log:\n${logs()}`);
        await sleep(200);
    }
}

const form = fields => ({ method: "POST", body: new URLSearchParams(fields) });

async function request(path, options) {
    const response = await fetch(BASE + path, options);
    const text = await response.text();
    return { status: response.status, body: text && JSON.parse(text), text };
}

async function ok(path, options) {
    const response = await request(path, options);
    assert.ok(response.status < 300, `${path}: ${response.status} ${response.text}`);
    return response.body;
}

async function admin(method, path, body) {
    const { access_token } = await ok(
        "/realms/master/protocol/openid-connect/token",
        form({
            grant_type: "password",
            client_id: "admin-cli",
            username: "admin",
            password: "admin"
        })
    );
    return request(`/admin/realms${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${access_token}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
    });
}

let clients = 0;

async function createClient(protocolMappers, settings) {
    const clientId = `client-${++clients}`;
    const { status, text } = await admin(
        "POST",
        `/${REALM}/clients`,
        client(clientId, protocolMappers, settings)
    );
    assert.equal(status, 201, text);
    return clientId;
}

const decode = token => JSON.parse(Buffer.from(token.split(".")[1], "base64url"));

async function signIn(
    clientId,
    username,
    { scope = "openid", userinfoStatus = 200 } = {}
) {
    const oidc = `/realms/${REALM}/protocol/openid-connect`;
    const credentials = { client_id: clientId, client_secret: PASSWORD };
    const tokens = await ok(
        `${oidc}/token`,
        form({
            grant_type: "password",
            username,
            password: PASSWORD,
            scope,
            ...credentials
        })
    );
    const {
        status,
        body: userinfo,
        text
    } = await request(`${oidc}/userinfo`, {
        headers: { Authorization: `Bearer ${tokens.access_token}` }
    });
    assert.equal(status, userinfoStatus, `userinfo: ${status} ${text}`);
    const introspection = await ok(
        `${oidc}/token/introspect`,
        form({ token: tokens.access_token, ...credentials })
    );
    assert.equal(introspection.active, true);
    return {
        access: decode(tokens.access_token),
        id: decode(tokens.id_token),
        userinfo,
        introspection
    };
}

async function groupsOf(...args) {
    const places = Object.entries(await signIn(...args));
    return Object.fromEntries(places.map(([place, claims]) => [place, claims.groups]));
}

const everywhere = groups => ({
    access: groups,
    id: groups,
    userinfo: groups,
    introspection: groups
});

before(async () => {
    spawnSync("docker", ["rm", "--force", "--volumes", CONTAINER]);
    docker("build", "--target", "test", "--tag", CONTAINER, DIRECTORY);
    docker(
        ...["run", "--detach", "--name", CONTAINER],
        ...["--publish", `${new URL(BASE).host}:8080`],
        ...["--env", "KC_BOOTSTRAP_ADMIN_USERNAME=admin"],
        ...["--env", "KC_BOOTSTRAP_ADMIN_PASSWORD=admin"],
        ...[CONTAINER, "start-dev"]
    );
    const deadline = Date.now() + 180_000;
    await logged(/Listening on:/, deadline);
    const { status, text } = await admin("POST", "", realm);
    assert.equal(status, 201, text);
});

after(() => docker("rm", "--force", "--volumes", CONTAINER));

test("puts the ids of the user's groups and of all their parents in the claim", async () => {
    const clientId = await createClient([groupClaim()]);
    assert.deepEqual(
        await groupsOf(clientId, "oncall"),
        everywhere([ENGINEERING, PLATFORM, ONCALL])
    );
});

test("keeps the id of a group that is renamed", async () => {
    const clientId = await createClient([groupClaim()]);
    const path = `/${REALM}/groups/${PLATFORM}`;
    assert.equal((await admin("PUT", path, { name: "renamed" })).status, 204);
    try {
        assert.equal((await admin("GET", path)).body.name, "renamed");
        assert.deepEqual(
            await groupsOf(clientId, "oncall"),
            everywhere([ENGINEERING, PLATFORM, ONCALL])
        );
    } finally {
        await admin("PUT", path, { name: "platform" });
    }
});

test("skips the excluded top-level group and every group below it", async () => {
    const excluding = await createClient([groupClaim()]);
    assert.deepEqual(
        await groupsOf(excluding, "synced"),
        everywhere([ENGINEERING, PARTNERS, NAMED_LIKE_EXCLUDED])
    );
    const spaced = await createClient([groupClaim({ "excluded.group": " sync-check " })]);
    assert.deepEqual(
        await groupsOf(spaced, "synced"),
        await groupsOf(excluding, "synced")
    );
    const including = await createClient([groupClaim({ "excluded.group": "" })]);
    assert.deepEqual(
        await groupsOf(including, "synced"),
        everywhere([ENGINEERING, PARTNERS, NAMED_LIKE_EXCLUDED, id(20), id(21), id(22)])
    );
});

test("adds the roles of the role client and of no other client", async () => {
    const withRoles = await createClient([groupClaim()]);
    assert.deepEqual(
        await groupsOf(withRoles, "admin"),
        everywhere([ENGINEERING, ADMINS, "admin", "viewer"])
    );
    const withoutRoles = await createClient([groupClaim({ "role.client": "" })]);
    assert.deepEqual(
        await groupsOf(withoutRoles, "admin"),
        everywhere([ENGINEERING, ADMINS])
    );
});

test("adds only the roles that the scope of the signed-in client allows", async () => {
    assert.deepEqual(
        await groupsOf("scoped", "admin"),
        everywhere([ENGINEERING, ADMINS, "viewer"])
    );
});

test("adds a role that another role includes", async () => {
    const clientId = await createClient([groupClaim()]);
    assert.deepEqual(await groupsOf(clientId, "composed"), everywhere(["viewer"]));
});

test("adds no roles of a role client that is disabled", async () => {
    const clientId = await createClient([groupClaim({ "role.client": "disabled" })]);
    assert.deepEqual(await groupsOf(clientId, "retired"), everywhere([]));

    const [disabled] = (await admin("GET", `/${REALM}/clients?clientId=disabled`)).body;
    const path = `/${REALM}/clients/${disabled.id}`;
    assert.equal((await admin("PUT", path, { ...disabled, enabled: true })).status, 204);
    try {
        assert.deepEqual(
            await groupsOf(clientId, "retired"),
            everywhere(["disabled-role"])
        );
    } finally {
        await admin("PUT", path, { ...disabled, enabled: false });
    }
});

for (const [title, { protocolMapper, config, username, role }] of Object.entries({
    "a role that a mapper adds": {
        protocolMapper: "oidc-hardcoded-role-mapper",
        config: { role: "dashboard.viewer" },
        username: "nobody",
        role: "viewer"
    },
    "a role under the name that a mapper gives it": {
        protocolMapper: "oidc-role-name-mapper",
        config: { role: "dashboard.viewer", "new.role.name": "dashboard.renamed" },
        username: "composed",
        role: "renamed"
    }
})) {
    test(`adds ${title}, as resource_access has it`, async () => {
        const clientId = await createClient([
            groupClaim(),
            mapper("roles", protocolMapper, config)
        ]);
        const { access } = await signIn(clientId, username);
        assert.deepEqual(access.groups, [role]);
        assert.deepEqual(access.resource_access.dashboard.roles, [role]);
    });
}

const COMPETITORS = {
    "a group membership mapper": {
        writes: ADMINS,
        mappers: name => [
            mapper(name, "oidc-group-membership-mapper", {
                "claim.name": "groups",
                "full.path": "false",
                ...switches("true")
            })
        ]
    },
    "a client role mapper": {
        writes: "other-role",
        mappers: name => [
            mapper(name, "oidc-usermodel-client-role-mapper", {
                "claim.name": "groups",
                "usermodel.clientRoleMapping.clientId": "other",
                multivalued: "true",
                ...switches("true")
            })
        ]
    },
    "a hardcoded claim": {
        writes: "admin",
        mappers: name => [hardcoded(name)]
    },
    "the optional scope microprofile-jwt": {
        writes: "realm-role",
        mappers: () => [],
        scope: "openid microprofile-jwt"
    }
};

for (const [title, { writes, mappers, scope }] of Object.entries(COMPETITORS)) {
    test(`replaces what ${title} wrote`, async () => {
        const alone = await createClient(mappers("alone"));
        const { access } = await groupsOf(alone, "partner", { scope });
        assert.ok([access].flat().includes(writes), `${title} wrote ${access}`);

        for (const [name, competitor] of [
            ["a", "z"],
            ["z", "a"]
        ]) {
            const clientId = await createClient([
                groupClaim({}, name),
                ...mappers(competitor)
            ]);
            assert.deepEqual(
                await groupsOf(clientId, "partner", { scope }),
                everywhere([PARTNERS, NAMED_AS_ADMINS_ID, NAMED_AS_ROLE])
            );
        }
    });
}

test("gives a user without groups and roles an empty array", async () => {
    const clientId = await createClient([groupClaim(), hardcoded()]);
    assert.deepEqual(await groupsOf(clientId, "nobody"), everywhere([]));
});

for (const [place, name] of Object.entries(SWITCHES)) {
    test(`replaces the claim only in ${place} when only ${name} is on`, async () => {
        const clientId = await createClient([
            groupClaim({ ...switches("false"), [name]: "true" }),
            hardcoded()
        ]);
        assert.deepEqual(await groupsOf(clientId, "oncall"), {
            ...everywhere("admin"),
            [place]: [ENGINEERING, PLATFORM, ONCALL]
        });
    });
}

test("follows the older switches where introspection and userinfo have none", async () => {
    const ids = [ENGINEERING, PLATFORM, ONCALL];
    for (const [place, follower] of [
        ["access", "introspection"],
        ["id", "userinfo"]
    ]) {
        const clientId = await createClient([
            groupClaim({
                ...switches("false"),
                [SWITCHES[place]]: "true",
                [SWITCHES[follower]]: undefined
            }),
            hardcoded()
        ]);
        assert.deepEqual(await groupsOf(clientId, "oncall"), {
            ...everywhere("admin"),
            [place]: ids,
            [follower]: ids
        });
    }
});

test("adds the claim to a lightweight access token only when lightweight.claim is on", async () => {
    const lightweight = {
        attributes: { "client.use.lightweight.access.token.enabled": "true" }
    };
    const refused = { userinfoStatus: 401 };
    const ids = [ENGINEERING, PLATFORM, ONCALL];

    const off = await createClient([groupClaim()], lightweight);
    assert.deepEqual(await groupsOf(off, "oncall", refused), {
        access: undefined,
        id: ids,
        userinfo: undefined,
        introspection: ids
    });
    const on = await createClient(
        [groupClaim({ "lightweight.claim": "true" })],
        lightweight
    );
    assert.deepEqual((await groupsOf(on, "oncall", refused)).access, ids);
});

test("puts every id in the claim for a user in several hundred groups", async () => {
    const clientId = await createClient([groupClaim()]);
    assert.deepEqual(await groupsOf(clientId, "many"), everywhere(MANY));
});

test("the admin console shows every setting", async () => {
    const { protocolMapperTypes } = (await admin("GET", "/../serverinfo")).body;
    const { properties } = protocolMapperTypes["openid-connect"].find(
        type => type.id === "otterscale-group-claim-mapper"
    );
    assert.deepEqual(Object.fromEntries(properties.map(p => [p.name, p.defaultValue])), {
        "claim.name": undefined,
        "role.client": undefined,
        "excluded.group": undefined,
        ...switches("true"),
        "lightweight.claim": "false"
    });
});

for (const [title, config] of Object.entries({
    "every setting": {},
    "another claim": { "claim.name": "teams" },
    "an empty role.client and excluded.group": {
        "role.client": "",
        "excluded.group": ""
    },
    "no role.client and excluded.group": {
        "role.client": undefined,
        "excluded.group": undefined
    }
})) {
    test(`the admin API accepts a mapper with ${title}`, async () => {
        const clientId = await createClient();
        const [{ id }] = (await admin("GET", `/${REALM}/clients?clientId=${clientId}`))
            .body;
        const settings = groupClaim(config);
        const { status, text } = await admin(
            "POST",
            `/${REALM}/clients/${id}/protocol-mappers/models`,
            settings
        );
        assert.equal(status, 201, text);
        const { access } = await signIn(clientId, "oncall");
        const { groups, teams } = access;
        const ids = [ENGINEERING, PLATFORM, ONCALL];
        assert.deepEqual(
            { groups, teams },
            { groups: undefined, teams: undefined, [settings.config["claim.name"]]: ids }
        );
    });
}

test("the admin API refuses every claim that Keycloak fills in", async () => {
    const places = Object.values(await signIn(await createClient(), "admin"));
    const claims = new Set([...places.flatMap(Object.keys), "act", "address"]);
    assert.ok(claims.has("resource_access") && claims.has("username"), [...claims]);
    const accepted = [];
    for (const claim of claims) {
        const { status } = await admin(
            "POST",
            `/${REALM}/clients/${DASHBOARD}/protocol-mappers/models`,
            groupClaim({ "claim.name": claim }, `claim ${claim}`)
        );
        if (status !== 400) accepted.push(claim);
    }
    assert.deepEqual(accepted, []);
});

const INVALID = {
    "a missing claim.name": { "claim.name": undefined },
    "an empty claim.name": { "claim.name": "" },
    "a claim.name with a dot": { "claim.name": "access.groups" },
    "a claim.name with a space after it": { "claim.name": "groups " },
    "a role.client that does not exist": { "role.client": "gone" }
};

for (const [title, config] of Object.entries(INVALID)) {
    test(`the admin API refuses ${title}`, async () => {
        const { status, text } = await admin(
            "POST",
            `/${REALM}/clients/${DASHBOARD}/protocol-mappers/models`,
            groupClaim(config)
        );
        assert.equal(status, 400);
        assert.ok(text.includes(Object.keys(config)[0]), text);
    });
}

for (const clientId of [
    "imported-without-claim-name",
    "imported-with-dotted-claim-name",
    "imported-with-claim-of-keycloak"
]) {
    test(`a mapper ${clientId} writes nothing and logs why`, async () => {
        const claims = await signIn(clientId, "oncall");
        assert.ok(!JSON.stringify(claims).includes(ENGINEERING));
        await logged(
            new RegExp(
                `WARN.*"broken", for client "${clientId}" of realm "${REALM}".*claim\\.name`
            )
        );
    });
}

test("a mapper whose role client is gone writes the ids and logs why", async () => {
    const clientId = "imported-with-unknown-role-client";
    assert.deepEqual(
        await groupsOf(clientId, "admin"),
        everywhere([ENGINEERING, ADMINS])
    );
    await logged(
        new RegExp(`WARN.*"broken", for client "${clientId}" of realm "${REALM}".*"gone"`)
    );
});
