import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { IMAGE, docker, form, keycloak, mapper, removeContainer } from "./keycloak.js";

const KEYCLOAK = "gm-keycloak-guard-test";
const OPENLDAP = "gm-openldap-guard-test";
const PASSWORD = "password";
const ADMIN_DN = "cn=admin,dc=test";

const { start, ok, admin } = keycloak(KEYCLOAK, 18301, "/auth");

const SLAPD_CONF = `
include /etc/openldap/schema/core.schema
include /etc/openldap/schema/cosine.schema
include /etc/openldap/schema/inetorgperson.schema
attributetype ( 1.2.840.113556.1.4.2 NAME 'objectGUID'
    EQUALITY octetStringMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.40 SINGLE-VALUE )
attributetype ( 1.2.840.113556.1.4.221 NAME 'sAMAccountName'
    EQUALITY caseIgnoreMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 SINGLE-VALUE )
modulepath /usr/lib/openldap
moduleload back_mdb
database mdb
suffix dc=test
rootdn ${ADMIN_DN}
rootpw ${PASSWORD}
directory /tmp
dbnosync
`;

const SERVERS = {
    objectGUID: { vendor: "ad", name: "sAMAccountName", dn: "distinguishedName" },
    entryUUID: { vendor: "other", name: "cn", dn: "entryDN" }
};

const objectGUIDWithPlusAndSlash = () =>
    randomBytes(16).fill(0xfb, 6, 9).toString("base64");

const ldap = ldif =>
    execFileSync(
        "docker",
        [
            ...["exec", "--interactive", OPENLDAP, "ldapmodify", "-a", "-x"],
            ...["-H", "ldap://localhost:3890", "-D", ADMIN_DN, "-w", PASSWORD]
        ],
        { input: ldif, stdio: "pipe" }
    );

const component = (name, providerId, config, more) => ({
    name,
    providerId,
    config: Object.fromEntries(
        Object.entries(config).map(([key, value]) => [key, [`${value}`]])
    ),
    ...more
});

const userAttribute = (name, ldapAttribute) =>
    component(name, "user-attribute-ldap-mapper", {
        "user.model.attribute": name,
        "ldap.attribute": ldapAttribute,
        "read.only": true
    });

async function connect(identifier, groupSettings) {
    const realm = `realm-${randomUUID()}`;
    const base = `ou=${realm},dc=test`;
    const { vendor, name, dn } = SERVERS[identifier];
    const server = randomUUID();

    const entry = (rdn, objectClass, attributes) => `dn: ${rdn},${base}
objectClass: ${objectClass}
objectClass: extensibleObject
objectGUID:: ${objectGUIDWithPlusAndSlash()}
distinguishedName: ${rdn},${base}
${attributes}

`;
    const userEntry = username =>
        entry(
            `uid=${username}`,
            "inetOrgPerson",
            `cn: ${username}\nsn: Test\nmail: ${username}@test\nuserPassword: ${PASSWORD}`
        );
    const groupEntry = (group, member) =>
        entry(
            `cn=${group}`,
            "groupOfNames",
            `sAMAccountName: ${group}\nmember: uid=${member},${base}`
        );
    ldap(
        `dn: ${base}\nobjectClass: organizationalUnit\n\n` +
            userEntry("alice") +
            userEntry("bob") +
            groupEntry("team", "alice")
    );

    const groupMapper = settings =>
        component("groups", "group-ldap-mapper", {
            "groups.dn": base,
            "group.name.ldap.attribute": identifier,
            "group.object.classes": "groupOfNames",
            "mapped.group.attributes": `${name},${dn}`,
            "membership.ldap.attribute": "member",
            "membership.attribute.type": "DN",
            "preserve.group.inheritance": false,
            mode: "READ_ONLY",
            ...settings
        });

    const connection = component(
        "directory",
        "ldap",
        {
            vendor,
            connectionUrl: "ldap://localhost:3890",
            authType: "simple",
            bindDn: ADMIN_DN,
            bindCredential: PASSWORD,
            usersDn: base,
            userObjectClasses: "inetOrgPerson",
            usernameLDAPAttribute: "uid",
            rdnLDAPAttribute: "uid",
            uuidLDAPAttribute: identifier,
            editMode: "READ_ONLY",
            importEnabled: true,
            cachePolicy: "NO_CACHE"
        },
        {
            id: server,
            subComponents: {
                "org.keycloak.storage.ldap.mappers.LDAPStorageMapper": [
                    userAttribute("username", "uid"),
                    userAttribute("email", "mail"),
                    userAttribute("firstName", "cn"),
                    userAttribute("lastName", "sn"),
                    groupMapper(groupSettings)
                ]
            }
        }
    );

    const call = (method, path, body) => admin(method, `/${realm}${path}`, body);

    async function succeed(method, path, body) {
        const response = await call(method, path, body);
        assert.ok(response.status < 300, `${method} ${path}: ${response.text}`);
        return response.body;
    }

    const created = await admin("POST", "", {
        realm,
        enabled: true,
        groups: [{ name: "own" }],
        clients: [
            {
                clientId: "app",
                secret: PASSWORD,
                directAccessGrantsEnabled: true,
                protocolMappers: [
                    mapper("groups", "otterscale-group-claim-mapper", {
                        "claim.name": "groups",
                        "access.token.claim": "true"
                    })
                ]
            }
        ],
        components: { "org.keycloak.storage.UserStorageProvider": [connection] }
    });
    assert.equal(created.status, 201, created.text);

    return {
        base,
        server,
        addGroup: (group, member) => ldap(groupEntry(group, member)),
        groupMapper,
        call,
        succeed,

        async sync() {
            const mappers = await succeed("GET", `/components?parent=${server}`);
            for (const { id, providerId } of mappers) {
                if (providerId !== "group-ldap-mapper") continue;
                const path = `/user-storage/${server}/mappers/${id}/sync`;
                const result = await succeed("POST", `${path}?direction=fedToKeycloak`);
                assert.equal(result.failed, 0);
            }
        },

        async group(value) {
            const groups = await succeed("GET", "/groups?briefRepresentation=false");
            return groups.find(
                group => group.name === value || group.attributes[name]?.includes(value)
            );
        },

        async userId(username) {
            const users = await succeed("GET", `/users?username=${username}&exact=true`);
            return users[0]?.id;
        },

        async groupIdsAfterSignIn(username) {
            const { access_token } = await ok(
                `/realms/${realm}/protocol/openid-connect/token`,
                form({
                    grant_type: "password",
                    client_id: "app",
                    client_secret: PASSWORD,
                    username,
                    password: PASSWORD
                })
            );
            const claims = Buffer.from(access_token.split(".")[1], "base64url");
            return JSON.parse(claims).groups;
        }
    };
}

const EDITS = {
    "adding a member to": {
        instead: "Add members to it there.",
        request: async ({ userId }, { id }) => [
            "PUT",
            `/users/${await userId("bob")}/groups/${id}`
        ]
    },
    "creating a user in": {
        instead: "Add members to it there.",
        request: (_, { path }) => ["POST", "/users", { username: "new", groups: [path] }]
    },
    renaming: {
        instead: "Rename or move it there.",
        request: (_, group) => ["PUT", `/groups/${group.id}`, { ...group, name: "nicer" }]
    },
    moving: {
        instead: "Rename or move it there.",
        request: async ({ group }, moved) => [
            "POST",
            `/groups/${(await group("own")).id}/children`,
            moved
        ]
    },
    deleting: {
        instead:
            "Delete it there if nobody uses it any more. If only this copy in Keycloak is left over, give it the attribute missing-since first.",
        request: (_, { id }) => ["DELETE", `/groups/${id}`]
    }
};

function assertRefused({ status, body, text }, dn, instead) {
    assert.equal(status, 400, text);
    assert.equal(body.errorMessage, `The group ${dn} comes from AD or LDAP. ${instead}`);
}

const STARTUP_REALM = {
    realm: "startup",
    enabled: true,
    groups: [{ name: randomUUID(), attributes: { entryDN: ["cn=team"] } }]
};
STARTUP_REALM.users = [
    { username: "member", groups: [`/${STARTUP_REALM.groups[0].name}`] }
];

const writeAndRun = (variable, file, command) => [
    "-c",
    `mkdir -p "$(dirname ${file})" && printf '%s\\n' "$${variable}" > ${file} && exec ${command}`
];

before(async () => {
    removeContainer(OPENLDAP);
    await start(
        ...["--env", `REALM=${JSON.stringify(STARTUP_REALM)}`],
        ...["--entrypoint", "sh", IMAGE],
        ...writeAndRun(
            "REALM",
            "/opt/keycloak/data/import/startup-realm.json",
            "/opt/keycloak/bin/kc.sh start-dev --import-realm"
        )
    );
    docker(
        ...["run", "--detach", "--name", OPENLDAP, "--network", `container:${KEYCLOAK}`],
        ...["--env", `SLAPD_CONF=${SLAPD_CONF}`, "--entrypoint", "sh"],
        "osixia/openldap:2.6.15",
        ...writeAndRun(
            "SLAPD_CONF",
            "/tmp/slapd.conf",
            "slapd -f /tmp/slapd.conf -h ldap://:3890 -d none"
        )
    );
    const deadline = Date.now() + 10_000;
    for (;;) {
        try {
            ldap("dn: dc=test\nobjectClass: domain\n");
            break;
        } catch (error) {
            if (Date.now() > deadline) {
                docker("logs", OPENLDAP);
                throw error;
            }
            await sleep(200);
        }
    }
});

after(() => {
    removeContainer(OPENLDAP);
    removeContainer(KEYCLOAK);
});

for (const identifier of Object.keys(SERVERS)) {
    test(`refuses changes of a group that is named by its ${identifier}`, async t => {
        const directory = await connect(identifier);
        const { base, call, succeed, group, groupIdsAfterSignIn, sync } = directory;
        await sync();
        const { id } = await group("team");
        const state = async () => ({
            group: await succeed("GET", `/groups/${id}`),
            alice: await groupIdsAfterSignIn("alice"),
            bob: await groupIdsAfterSignIn("bob"),
            users: (await succeed("GET", "/users")).map(user => user.username).sort()
        });
        const before = await state();
        assert.deepEqual([before.alice, before.bob], [[id], []]);

        for (const [edit, { instead, request }] of Object.entries(EDITS)) {
            await t.test(edit, async () => {
                const response = await call(...(await request(directory, before.group)));
                assertRefused(response, `cn=team,${base}`, instead);
                assert.deepEqual(await state(), before);
            });
        }
    });
}

test("refuses to move a directory's group out of a group, or to delete that group", async () => {
    const { call, succeed, group } = await connect("entryUUID");
    const own = await group("own");
    const middle = await succeed("POST", `/groups/${own.id}/children`, {
        name: "middle"
    });
    const inner = await succeed("POST", `/groups/${middle.id}/children`, {
        name: randomUUID(),
        attributes: { entryDN: ["cn=inner"] }
    });
    const attributes = { "missing-since": ["2026-01-01"] };
    await succeed("PUT", `/groups/${own.id}`, { ...own, attributes });

    assertRefused(await call("POST", "/groups", inner), "cn=inner", EDITS.moving.instead);
    for (const { id } of [own, middle]) {
        assertRefused(
            await call("DELETE", `/groups/${id}`),
            "cn=inner",
            EDITS.deleting.instead
        );
    }
    assert.deepEqual(
        (await succeed("GET", `/groups/${middle.id}/children`)).map(child => child.id),
        [inner.id]
    );
});

test("refuses to add members to a directory's group through a group inside it", async () => {
    const { base, call, succeed, group, userId, groupIdsAfterSignIn, sync } =
        await connect("objectGUID");
    await sync();
    const team = await group("team");
    const inner = await succeed("POST", `/groups/${team.id}/children`, { name: "inner" });
    const innermost = await succeed("POST", `/groups/${inner.id}/children`, {
        name: "innermost"
    });
    const own = await group("own");
    const bob = await userId("bob");
    await succeed("PUT", `/users/${bob}/groups/${own.id}`);

    const reason = "Members of a group inside it get its access too, so";
    for (const { id, path } of [inner, innermost]) {
        const user = { username: "new", groups: [path] };
        for (const request of [
            ["PUT", `/users/${bob}/groups/${id}`],
            ["POST", "/users", user]
        ]) {
            const instead = `${reason} add them in AD or LDAP instead.`;
            assertRefused(await call(...request), `cn=team,${base}`, instead);
        }
        assertRefused(
            await call("POST", `/groups/${id}/children`, own),
            `cn=team,${base}`,
            `${reason} do not move a group into it.`
        );
    }
    assertRefused(
        await call("POST", `/groups/${team.id}/children`, own),
        `cn=team,${base}`,
        `${reason} do not move a group into it.`
    );
    assertRefused(
        await call("PUT", `/users/${bob}/groups/${team.id}/`),
        `cn=team,${base}`,
        EDITS["adding a member to"].instead
    );
    assert.deepEqual(await groupIdsAfterSignIn("bob"), [own.id]);
    assert.equal(await userId("new"), undefined);

    await succeed("PUT", `/groups/${innermost.id}`, { ...innermost, name: "renamed" });
    const extra = await succeed("POST", `/groups/${team.id}/children`, { name: "extra" });
    await succeed("DELETE", `/groups/${extra.id}`);
    await succeed("POST", "/groups", inner);
    await succeed("PUT", `/users/${bob}/groups/${innermost.id}`);
    assert.deepEqual(
        await groupIdsAfterSignIn("bob"),
        [own.id, inner.id, innermost.id].sort()
    );
});

for (const [title, group] of Object.entries({
    "has the name of a directory's group, but no DN": { name: randomUUID() },
    "has a DN, but no identifier as its name": {
        name: "team",
        attributes: { entryDN: ["cn=team"] }
    }
})) {
    test(`allows every change of a group that ${title}`, async () => {
        const directory = await connect("entryUUID");
        const { succeed } = directory;
        await succeed("POST", "/groups", group);
        const { id } = await directory.group(group.name);
        for (const { request } of Object.values(EDITS)) {
            const current = await succeed("GET", `/groups/${id}`);
            await succeed(...(await request(directory, current)));
        }
        assert.equal((await directory.call("GET", `/groups/${id}`)).status, 404);
    });
}

test("allows giving a group its identifier back as its name", async () => {
    const { succeed, group } = await connect("entryUUID");
    const attributes = { entryDN: ["cn=team"] };
    const name = randomUUID();
    await succeed("POST", "/groups", { name: "renamed", attributes });
    const { id } = await group("renamed");
    await succeed("PUT", `/groups/${id}`, { name, attributes });
    assert.equal((await group(name)).id, id);
});

test("allows what a cleanup of groups that are gone does", async () => {
    const { call, succeed, server, base, group, userId, groupMapper, sync } =
        await connect("objectGUID");
    await sync();
    const team = await group("team");

    await succeed("POST", "/groups", { name: "otterscale-group-check" });
    await succeed("POST", "/components", {
        ...groupMapper({ "groups.path": "/otterscale-group-check" }),
        name: "check",
        parentId: server,
        providerType: "org.keycloak.storage.ldap.mappers.LDAPStorageMapper"
    });
    await sync();
    const check = await group("otterscale-group-check");
    const [copy] = await succeed("GET", `/groups/${check.id}/children`);
    assert.equal(copy.name, team.name);
    await succeed("DELETE", `/groups/${check.id}`);

    const marked = {
        ...team,
        attributes: { ...team.attributes, "missing-since": ["2026-01-01"] }
    };
    await succeed("PUT", `/groups/${team.id}`, marked);
    assertRefused(
        await call("PUT", `/groups/${team.id}`, { ...marked, name: "nicer" }),
        `cn=team,${base}`,
        EDITS.renaming.instead
    );
    assertRefused(
        await call("PUT", `/users/${await userId("bob")}/groups/${team.id}`),
        `cn=team,${base}`,
        EDITS["adding a member to"].instead
    );
    await succeed("DELETE", `/groups/${team.id}`);
    assert.equal(await group("team"), undefined);
});

test("refuses to delete a directory's group in a place like that of the cleanup", async () => {
    const { call, succeed, group } = await connect("entryUUID");
    await succeed("POST", "/groups", { name: "otterscale-group-check-old" });
    const similar = await group("otterscale-group-check-old");
    const own = await group("own");
    const nested = await succeed("POST", `/groups/${own.id}/children`, {
        name: "otterscale-group-check"
    });
    for (const parent of [similar, nested]) {
        const { id } = await succeed("POST", `/groups/${parent.id}/children`, {
            name: randomUUID(),
            attributes: { entryDN: ["cn=inner"] }
        });
        assertRefused(
            await call("DELETE", `/groups/${id}`),
            "cn=inner",
            EDITS.deleting.instead
        );
    }
});

for (const identifier of Object.keys(SERVERS)) {
    test(`takes over what changes in a directory with ${identifier}`, async () => {
        const { base, addGroup, group, groupIdsAfterSignIn, sync } =
            await connect(identifier);
        await sync();
        const { id } = await group("team");

        ldap(`dn: cn=team,${base}
changetype: modrdn
newrdn: cn=squad
deleteoldrdn: 1

dn: cn=squad,${base}
changetype: modify
replace: sAMAccountName
sAMAccountName: squad
-
replace: distinguishedName
distinguishedName: cn=squad,${base}
-
add: member
member: uid=bob,${base}
`);
        addGroup("new", "bob");
        await sync();
        assert.equal((await group("squad")).id, id);
        assert.deepEqual(await groupIdsAfterSignIn("alice"), [id]);
        assert.deepEqual(
            await groupIdsAfterSignIn("bob"),
            [id, (await group("new")).id].sort()
        );
    });
}

const DROP = { "drop.non.existing.groups.during.sync": true };
const remove = dn => ldap(`dn: ${dn}\nchangetype: delete\n`);

test("lets a sync delete the groups that are gone", async () => {
    const { base, addGroup, group, sync } = await connect("entryUUID", DROP);
    await sync();
    addGroup("new", "bob");
    remove(`cn=team,${base}`);
    await sync();
    assert.ok(await group("new"));
    assert.equal(await group("team"), undefined);
});

test("lets Keycloak sync the groups when an admin changes a user", async () => {
    // With inheritance, Keycloak syncs once it finds a user in a group that it does not know.
    const { base, addGroup, call, succeed, group, userId, sync } = await connect(
        "entryUUID",
        { ...DROP, "preserve.group.inheritance": true }
    );
    await sync();
    const bob = await userId("bob");
    addGroup("new", "bob");
    remove(`cn=team,${base}`);
    await succeed("POST", "/groups", { name: "other" });
    const { id } = await group("other");
    const { status, text } = await call("PUT", `/users/${bob}/groups/${id}`);
    assert.equal(status, 204, text);
    assert.ok(await group("new"));
    assert.equal(await group("team"), undefined);
});

test("lets Keycloak sync in the background", async () => {
    const { base, server, addGroup, succeed, group, sync } = await connect(
        "entryUUID",
        DROP
    );
    await sync();
    addGroup("new", "bob");
    remove(`cn=team,${base}`);
    const connection = await succeed("GET", `/components/${server}`);
    connection.config.fullSyncPeriod = ["1"];
    await succeed("PUT", `/components/${server}`, connection);
    const deadline = Date.now() + 20_000;
    while (!(await group("new")) || (await group("team"))) {
        assert.ok(Date.now() < deadline, "the groups did not sync");
        await sleep(200);
    }
});

const NOT_A_DEFAULT_GROUP = {
    team: "Every new user would get its access, so do not make it a default group.",
    inner: "Members of a group inside it get its access too, so do not make it a default group."
};

const SETS_DEFAULT_GROUP = {
    "setting it": ({ id }) => ["PUT", `/default-groups/${id}`],
    "saving the realm": ({ path }) => ["PUT", "", { defaultGroups: ["/own", path] }],
    "saving the realm in the admin console": ({ path }) => [
        "PUT",
        "/ui-ext",
        { defaultGroups: ["/own", path] }
    ]
};

for (const nameAttribute of ["entryUUID", "objectGUID"]) {
    for (const [way, request] of Object.entries(SETS_DEFAULT_GROUP)) {
        test(`refuses a directory's group as a default group by ${way}, ${nameAttribute}`, async () => {
            const { base, call, succeed, group, sync } = await connect(nameAttribute);
            await sync();
            const team = await group("team");
            const inner = await succeed("POST", `/groups/${team.id}/children`, {
                name: "inner"
            });
            const own = await group("own");
            await succeed("PUT", `/default-groups/${own.id}`);
            for (const [refused, instead] of [
                [team, NOT_A_DEFAULT_GROUP.team],
                [inner, NOT_A_DEFAULT_GROUP.inner]
            ]) {
                assertRefused(
                    await call(...request(refused)),
                    `cn=team,${base}`,
                    instead
                );
                const defaults = await succeed("GET", "/default-groups");
                assert.deepEqual(
                    defaults.map(group => group.id),
                    [own.id]
                );
            }
        });
    }
}

// Without its DN the jar does not know the group, as before the jar was loaded.
async function setDefaultBeforeTheJar({ succeed }, directoryGroup, defaultGroup) {
    const { id, attributes } = directoryGroup;
    await succeed("PUT", `/groups/${id}`, { ...directoryGroup, attributes: {} });
    await succeed("PUT", `/default-groups/${defaultGroup.id}`);
    await succeed("PUT", `/groups/${id}`, { ...directoryGroup, attributes });
}

test("lets a realm be saved whose default group is a directory's group already", async () => {
    const connection = await connect("entryUUID");
    const { succeed, group, sync } = connection;
    await sync();
    const team = await group("team");
    await setDefaultBeforeTheJar(connection, team, team);
    const realm = await succeed("GET", "");
    assert.deepEqual(realm.defaultGroups, [team.path]);
    for (const path of ["", "/ui-ext"]) {
        await succeed("PUT", path, { ...realm, displayName: `saved by ${path}` });
        assert.equal((await succeed("GET", "")).displayName, `saved by ${path}`);
        const defaults = await succeed("GET", "/default-groups");
        assert.deepEqual(
            defaults.map(group => group.id),
            [team.id]
        );
    }
});

async function signInAliceAsAdministrator({ base, succeed, group }) {
    const [{ id: client }] = await succeed("GET", "/clients?clientId=realm-management");
    const role = await succeed("GET", `/clients/${client}/roles/realm-admin`);
    const roles = `/groups/${(await group("team")).id}/role-mappings/clients/${client}`;
    await succeed("POST", roles, [role]);
    const realm = base.match(/^ou=(.*),/)[1];
    const { access_token } = await ok(
        `/realms/${realm}/protocol/openid-connect/token`,
        form({
            grant_type: "password",
            client_id: "admin-cli",
            username: "alice",
            password: PASSWORD
        })
    );
    return (method, path, body) =>
        ok(`/admin/realms/${realm}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${access_token}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(body)
        });
}

test("lets an administrator save the realm whose own new group arrives with it", async () => {
    const connection = await connect("objectGUID", {
        "mapped.group.attributes": "sAMAccountName,distinguishedName,cn"
    });
    const { addGroup, group, sync } = connection;
    await sync();
    const succeedAsAlice = await signInAliceAsAdministrator(connection);
    for (const path of ["", "/ui-ext"]) {
        const arriving = `new${path.replace("/", "-")}`;
        addGroup(arriving, "alice");
        await succeedAsAlice("PUT", path, { displayName: "changed" });
        assert.ok(await group(arriving));
    }
});

const CHANGES_BESIDE_A_GROUP_THAT_IS_GONE = {
    "adds a role to a group": async ({ succeed }, { id }) => [
        "POST",
        `/groups/${id}/role-mappings/realm`,
        [await succeed("GET", "/roles/offline_access")]
    ],
    "changes an attribute of a group": (_, team) => [
        "PUT",
        `/groups/${team.id}`,
        { ...team, attributes: { ...team.attributes, note: ["changed"] } }
    ],
    "creates a group": () => ["POST", "/groups", { name: "created" }],
    "deletes another group": async ({ succeed, group }) => {
        await succeed("POST", "/groups", { name: "other" });
        return ["DELETE", `/groups/${(await group("other")).id}`];
    }
};

for (const [change, request] of Object.entries(CHANGES_BESIDE_A_GROUP_THAT_IS_GONE)) {
    test(`lets Keycloak delete a group that is gone when an administrator ${change}`, async () => {
        const connection = await connect("entryUUID", {
            ...DROP,
            "preserve.group.inheritance": true
        });
        const { base, addGroup, group, sync } = connection;
        addGroup("old", "bob");
        await sync();
        const succeedAsAlice = await signInAliceAsAdministrator(connection);
        const [method, path, body] = await request(connection, await group("team"));
        // Keycloak syncs in the request, as alice is in a group that it does not know.
        addGroup("new", "alice");
        remove(`cn=old,${base}`);
        await succeedAsAlice(method, path, body);
        assert.ok(await group("new"));
        assert.equal(await group("old"), undefined);
    });
}

test("lets new users join a directory's group that is a default group", async () => {
    const connection = await connect("entryUUID");
    const { base, call, succeed, group, userId, groupIdsAfterSignIn, sync } = connection;
    await sync();
    await succeed("POST", "/users", { username: "existing" });
    const team = await group("team");
    const { id } = team;
    await setDefaultBeforeTheJar(connection, team, team);
    assertRefused(
        await call("PUT", `/users/${await userId("existing")}/groups/${id}`),
        `cn=team,${base}`,
        EDITS["adding a member to"].instead
    );
    await succeed("POST", "/users", { username: "local" });
    const groups = await succeed("GET", `/users/${await userId("local")}/groups`);
    assert.deepEqual(
        groups.map(group => group.id),
        [id]
    );
    assert.equal((await call("POST", "/users", { username: "bob" })).status, 409);
    assert.deepEqual(await groupIdsAfterSignIn("bob"), [id]);
});

test("lets new users join a default group inside a directory's group", async () => {
    const connection = await connect("entryUUID");
    const { succeed, group, sync } = connection;
    await sync();
    const team = await group("team");
    const inner = await succeed("POST", `/groups/${team.id}/children`, { name: "inner" });
    await setDefaultBeforeTheJar(connection, team, inner);
    await succeed("POST", "/users", { username: "local" });
});

test("refuses to create a user in a directory's group when another is a default", async () => {
    const { base, call, succeed, group, sync } = await connect("entryUUID");
    await sync();
    await succeed("PUT", `/default-groups/${(await group("own")).id}`);
    const { path } = await group("team");
    assertRefused(
        await call("POST", "/users", { username: "new", groups: [path] }),
        `cn=team,${base}`,
        EDITS["creating a user in"].instead
    );
});

test("lets Keycloak import users with their groups", async () => {
    const { addGroup, succeed, group, userId, groupIdsAfterSignIn, sync } = await connect(
        "entryUUID",
        {
            mode: "IMPORT"
        }
    );
    addGroup("other", "bob");
    await sync();
    const { id } = await group("team");
    // Finding alice imports her in an admin request, and signing in imports bob.
    const groups = await succeed("GET", `/users/${await userId("alice")}/groups`);
    assert.deepEqual(
        groups.map(group => group.id),
        [id]
    );
    assert.deepEqual(await groupIdsAfterSignIn("bob"), [(await group("other")).id]);
});

test("lets an admin import all users of a directory with their groups", async () => {
    const { server, succeed, group, userId } = await connect("entryUUID", {
        mode: "IMPORT"
    });
    const path = `/user-storage/${server}/sync?action=triggerFullSync`;
    const { added, failed } = await succeed("POST", path);
    assert.deepEqual({ added, failed }, { added: 2, failed: 0 });
    const groups = await succeed("GET", `/users/${await userId("alice")}/groups`);
    assert.deepEqual(
        groups.map(group => group.id),
        [(await group("team")).id]
    );
});

test("lets a partial import add a member and overwrite a group", async () => {
    const { succeed, group, userId, sync } = await connect("entryUUID");
    await sync();
    const team = await group("team");
    const users = [{ username: "imported", groups: [team.path] }];
    await succeed("POST", "/partialImport", { ifResourceExists: "FAIL", users });
    const groups = await succeed("GET", `/users/${await userId("imported")}/groups`);
    assert.deepEqual(
        groups.map(group => group.id),
        [team.id]
    );
    const { overwritten } = await succeed("POST", "/partialImport", {
        ifResourceExists: "OVERWRITE",
        groups: [{ name: team.name, path: team.path, attributes: team.attributes }]
    });
    assert.equal(overwritten, 1);
});

test("says that an email is taken when Keycloak finds a user to import", async () => {
    const { call, succeed, userId } = await connect("entryUUID", { mode: "IMPORT" });
    await succeed("POST", "/users", { username: "local" });
    const { status, body } = await call("PUT", `/users/${await userId("local")}`, {
        email: "alice@test"
    });
    assert.equal(status, 409);
    assert.equal(body.errorMessage, "User exists with same email");
});

test("keeps the groups of a disconnected directory until they are marked", async () => {
    const { server, call, succeed, group, sync } = await connect("entryUUID");
    await sync();
    const { id } = await group("team");
    await succeed("DELETE", `/components/${server}`);
    const team = await group("team");
    assert.equal(team.id, id);

    assert.equal((await call("DELETE", `/groups/${id}`)).status, 400);
    team.attributes["missing-since"] = ["any value"];
    await succeed("PUT", `/groups/${id}`, team);
    await succeed("DELETE", `/groups/${id}`);
});

test("lets Keycloak import a realm with directories' groups when it starts", async () => {
    const [{ id }] = (await admin("GET", "/startup/users?username=member")).body;
    const groups = (await admin("GET", `/startup/users/${id}/groups`)).body;
    assert.deepEqual(
        groups.map(group => group.name),
        [STARTUP_REALM.groups[0].name]
    );
});
