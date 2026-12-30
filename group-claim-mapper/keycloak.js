import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const DIRECTORY = fileURLToPath(new URL(".", import.meta.url));

export const IMAGE = "gm-keycloak-test";

export const docker = (...args) => execFileSync("docker", args, { stdio: "inherit" });

export const removeContainer = name =>
    spawnSync("docker", ["rm", "--force", "--volumes", name]);

export const mapper = (name, protocolMapper, config) => ({
    name,
    protocol: "openid-connect",
    protocolMapper,
    config
});

export const form = fields => ({ method: "POST", body: new URLSearchParams(fields) });

/** A Keycloak with the jar of this directory, in a container. */
export function keycloak(container, port, relativePath = "") {
    const host = `127.0.0.1:${port}`;

    const logs = () => {
        const { stdout, stderr } = spawnSync("docker", ["logs", container], {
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

    async function start(...optionsImageAndCommand) {
        const deadline = Date.now() + 180_000;
        removeContainer(container);
        docker("build", "--target", "test", "--tag", IMAGE, DIRECTORY);
        docker(
            ...["run", "--detach", "--name", container, "--publish", `${host}:8080`],
            ...["--env", "KC_BOOTSTRAP_ADMIN_USERNAME=admin"],
            ...["--env", "KC_BOOTSTRAP_ADMIN_PASSWORD=admin"],
            ...["--env", "KC_DB=dev-mem"],
            ...["--env", `KC_HTTP_RELATIVE_PATH=${relativePath || "/"}`],
            ...optionsImageAndCommand
        );
        await logged(/Listening on:/, deadline);
    }

    async function request(path, options) {
        const response = await fetch(`http://${host}${relativePath}${path}`, options);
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

    return { start, logged, request, ok, admin };
}
