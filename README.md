<p align="center">
    <i>🚀 <a href="https://keycloakify.dev">Keycloakify</a> v11 starter 🚀</i>
    <br/>
    <br/>
</p>

# Quick start

```bash
git clone https://github.com/keycloakify/keycloakify-starter
cd keycloakify-starter
yarn install # Or use an other package manager, just be sure to delete the yarn.lock if you use another package manager.
```

# Testing the theme locally

[Documentation](https://docs.keycloakify.dev/testing-your-theme)

# How to customize the theme

[Documentation](https://docs.keycloakify.dev/customization-strategies)

# Building the theme

You need to have [Maven](https://maven.apache.org/) installed to build the theme (Maven >= 3.1.1, Java >= 7).  
The `mvn` command must be in the $PATH.

-   On macOS: `brew install maven`
-   On Debian/Ubuntu: `sudo apt-get install maven`
-   On Windows: `choco install openjdk` and `choco install maven` (Or download from [here](https://maven.apache.org/download.cgi))

```bash
npm run build-keycloak-theme
```

Note that by default Keycloakify generates multiple .jar files for different versions of Keycloak.  
You can customize this behavior, see documentation [here](https://docs.keycloakify.dev/features/compiler-options/keycloakversiontargets).

# Group claim mapper

`group-claim-mapper/` is a Keycloak protocol mapper, with a check that [protects the groups of a directory](#groups-of-a-directory). The mapper gives an application stable group ids to grant access to, which the built-in mappers cannot: they only write group names and paths, and those change when somebody renames a group.

The mapper runs after every other mapper and replaces one claim with an array of strings:

-   the id of each group the user is in, and of all the parents of that group
-   the roles of one client, as Keycloak puts them in `resource_access` of the same token: limited to what the scope of the signed-in client allows, and with the roles that mappers such as `Hardcoded Role` add or rename

A user without groups and roles gets an empty array. Whatever other mappers wrote to the claim is removed, also when they are added later or run because of an optional scope. Group names never get into the claim, so nobody gains access by giving a group the name of a role or the id of another group.

The image of this repository, `ghcr.io/otterscale/keycloakify`, holds the jar with the mapper at `/otterscale-group-claim-mapper.jar`, next to the theme. Copy it to `/opt/keycloak/providers/` before Keycloak starts, then add a mapper of the type `otterscale-group-claim-mapper` ("Group IDs and Client Roles") to a client or a client scope.

**Check that Keycloak has loaded the mapper**, after an upgrade as well: `kcadm.sh get serverinfo` has to list `otterscale-group-claim-mapper`. When the jar is missing, Keycloak starts and people sign in as before, but the claim holds whatever other mappers write, group names included. Nothing refuses [changes of a directory's groups](#groups-of-a-directory) either. Keycloak logs nothing about it when it starts or when people sign in. The admin console no longer lists the mapper, but the admin API still returns it as part of its client or client scope, so finding it there does not mean that the jar is loaded.

**Use one mapper of this type per claim**, counting those that a client gets from its client scopes. With two, either may run last and overwrite the other.

| Setting                                                                                     | Meaning                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claim.name`                                                                                | The claim to replace, for example `groups`. Required. Must be a top-level claim, so dots are not allowed, and none that Keycloak fills in itself, such as `sub`, `email` or `resource_access`.                                                                                                                                              |
| `role.client`                                                                               | Client ID of the client whose roles are added. Empty adds no roles.                                                                                                                                                                                                                                                                         |
| `excluded.group`                                                                            | Name of a top-level group to skip, together with every group below it. Spaces around it do not count. Empty skips nothing.                                                                                                                                                                                                                  |
| `access.token.claim`, `id.token.claim`, `userinfo.token.claim`, `introspection.token.claim` | Where to replace the claim. Where it is off, the mapper does nothing and the values of other mappers stay. Without `introspection.token.claim`, `access.token.claim` decides for introspection, and without `userinfo.token.claim`, `id.token.claim` decides for userinfo. `access.token.claim` has no effect on lightweight access tokens. |
| `lightweight.claim`                                                                         | Whether to replace the claim in lightweight access tokens. Off by default, so the values of other mappers stay in them.                                                                                                                                                                                                                     |

Keycloak checks a mapper only when it is saved on its own, in the admin console or through the `protocol-mappers` endpoints of the admin API. It then refuses an invalid `claim.name` and a `role.client` that does not exist. It does not check mappers that come with a client, a client scope or an import. A mapper with wrong settings never makes a login fail:

-   With an invalid `claim.name` it does nothing, so the values of other mappers stay.
-   With a `role.client` that does not exist it writes the group ids without roles. This also happens when the client is deleted or its client ID changes.

Both log a warning with the names of the mapper, the client and the realm, for every token and every userinfo and introspection response that the mapper is switched on for. A `role.client` that is disabled adds no roles either, as in the rest of the token, and logs nothing.

Each group adds about 52 bytes to a token. The mapper never shortens the list because of its size, as that would silently take access away. A user in 300 groups gets an access token of about 17 KB, and many HTTP servers refuse headers larger than 8 KB. When groups come from a directory, import only the ones that are used to grant access.

## Groups of a directory

The jar also keeps administrators from renaming, moving or deleting a group of an AD or LDAP server in Keycloak, and from adding members to it. Such a change does not reach the directory, and Keycloak knows the group by its name and place only. After somebody renames, moves or deletes it, the next sync or login makes the group again with another id, so its members lose the access given to the old one. A member who is added in Keycloak has access that nobody sees in the directory. Roles and attributes of the group can still be changed.

Keycloak then answers with the status 400, leaves everything as it was, and says where to make the change:

> The group CN=ml-team,OU=Groups,DC=example,DC=com comes from AD or LDAP. Rename or move it there.

The admin API, which the admin console uses too, refuses to:

-   rename the group, or move it
-   add a member to it, also when creating a user
-   delete it, or a group that it is in
-   move another group into it, or add a member to a group inside it, as the members of such a group get its access too
-   make it, or a group inside it, a default group, as every new user would get its access. For this one, the admin console of Keycloak 26.8.2 shows only `{error}` instead of the reason

A group that was a default group before the jar was loaded stays one, and new users still join it. Remove it under **Realm settings** > **User registration** > **Default groups**, then reload the page in the browser: until then, the admin console sends the old default groups with every other change of the realm, and the jar refuses that. Users who have joined stay in the group.

Loading the jar is enough, no mapper has to be added. But the group mapper of the LDAP connection needs these settings:

-   **Group Name LDAP Attribute**: `objectGUID` for AD, or `entryUUID`. The jar knows the groups by such a name.
-   **Mapped Group Attributes**: `distinguishedName` or `entryDN` has to be in it, spelled like this.
-   **Mode**: `READ_ONLY`. With `LDAP_ONLY`, the jar does not refuse to add a user of the directory, and Keycloak tries to change the group in the directory. With `IMPORT`, creating a user who exists in the directory can fail with such a message instead of saying that the user exists.

Set the connection to **Edit mode** `READ_ONLY` too. With `WRITABLE`, a user can stay in the directory whose creation was refused.

What the directory changes still arrives. Logins, syncs and imports of a realm are never refused, nor is a partial import, which can overwrite a group. The cleanup job of the otterscale chart has to delete two kinds of groups, so these can be deleted: those with the attribute `missing-since`, which marks groups that are gone from the directory, and those inside the top-level group `otterscale-group-check`, where the job makes copies of the current groups to compare.

To delete a group that Keycloak no longer gets from the directory, for example because the connection was removed, add the attribute `missing-since` to it first, with any value, and to every group of a directory inside it. A copy that is left over can have the same DN as a group that is still in use, so do not delete that one in the directory.

**This prevents mistakes, it is no security boundary.** An administrator can remove the attributes of a group first. A workflow with the step `join-group` can add members, and the SCIM API of a realm, which is off by default, does not refuse anything. At sign-in, mappers can put people in a directory's group too: `hardcoded-ldap-group-mapper` of an LDAP connection, and mappers of an identity provider such as `Hardcoded Group` and `Advanced Claim to Group`. Keep **Groups Path** of the group mapper at `/`: renaming or moving a Keycloak group that the directory's groups are in is not refused, and gives them all new ids.

## Building and testing the jar

You need [Docker](https://docs.docker.com/get-docker/) with BuildKit, and Node.js. Java and Maven are not needed.

```bash
npm run build-group-claim-mapper # Writes dist_keycloak/otterscale-group-claim-mapper.jar
npm run test-group-claim-mapper  # Runs Keycloak with the jar, and OpenLDAP, and checks what they do
```

## Upgrading Keycloak

The jar uses internal classes of Keycloak, which can change in any release. **Rebuild and retest it for every Keycloak upgrade, patch releases included:** change the Keycloak version in the first line of `group-claim-mapper/Dockerfile`, run the test, and release a new image. The jar is compiled against the libraries of that Keycloak image and tested on the same image.

# Initializing the account theme

```bash
npx keycloakify initialize-account-theme
```

# Initializing the email theme

```bash
npx keycloakify initialize-email-theme
```

# GitHub Actions

The starter comes with a generic GitHub Actions workflow that builds the theme and the mapper, tests the mapper, and publishes
the jars [as GitHub releases artifacts](https://github.com/keycloakify/keycloakify-starter/releases/tag/v10.0.0) and in the image `ghcr.io/otterscale/keycloakify`.  
To release a new version **just update the `package.json` version and push**.

To enable the workflow go to your fork of this repository on GitHub then navigate to:
`Settings` > `Actions` > `Workflow permissions`, select `Read and write permissions`.
