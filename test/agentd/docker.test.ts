import { describe, expect, it } from "vitest";
import { Docker, dockerRunArgs, mountsFor, type DockerSpec } from "../../src/agentd/docker.js";
import { parseWorkers } from "../../src/agentd/workers.js";

const SPEC: DockerSpec = {
  name: "minisforum-w4", image: "ghcr.io/shinaoka/agent-swarm-worker:2026-12-25", cwd: "/home/agent/projects/workers/minisforum-w4",
  mounts: ["/home/agent/projects/workers/minisforum-w4:/home/agent/projects/workers/minisforum-w4", "/home/agent/.kache:/home/agent/.kache", "/home/agent/.pi/oauth:/root/.pi:ro"],
  cpus: "6", memory: "24g", command: ["worker-runner", "--job", "/home/agent/.agent/job.json"], env: { MATRIX_USER: "@minisforum-w4:s" },
};

describe("the docker runtime (#164)", () => {
  it("runs the slot at its own absolute path, with its mounts, limits and the same command", () => {
    const args = dockerRunArgs(SPEC);
    expect(args.slice(0, 4)).toEqual(["run", "-d", "--init", "--name"]);
    expect(args).toContain(`${SPEC.cwd}:${SPEC.cwd}`);
    expect(args).toEqual(expect.arrayContaining(["--cpus", "6", "--memory", "24g", "-w", SPEC.cwd]));
    expect(args).toEqual(expect.arrayContaining(["-e", "MATRIX_USER=@minisforum-w4:s"]));
    // the slot is mounted once, even when the kind lists it too
    expect(args.filter((a) => a === `${SPEC.cwd}:${SPEC.cwd}`)).toHaveLength(1);
    expect(args.slice(-3)).toEqual(["worker-runner", "--job", "/home/agent/.agent/job.json"]);
    expect(args[args.indexOf(SPEC.image) + 1]).toBe("worker-runner");
  });

  it("starts, inspects, reads and removes a container through docker", async () => {
    const calls: string[][] = [];
    const d = new Docker(async (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, stdout: args[0] === "inspect" ? "running|0" : "cid\n", stderr: "" }; });
    expect(await d.run(SPEC)).toBe("cid");
    expect(await d.exists("x")).toBe(true);
    expect(await d.state("x")).toEqual({ status: "running", exit: 0 });
    expect(await d.logs("x", 40)).toBe("cid\n"); // the fake returns the same stdout for every non-inspect call
    await d.stop("x");
    expect(calls.map((c) => c.slice(0, 3).join(" "))).toEqual([
      "docker run -d", "docker inspect -f", "docker inspect -f", "docker logs --tail", "docker stop --time", "docker rm -f",
    ]);
  });

  it("refuses to start when docker fails", async () => {
    const d = new Docker(async () => ({ code: 125, stdout: "", stderr: "no such image" }));
    await expect(d.run(SPEC)).rejects.toThrow(/docker run failed \(125\): no such image/);
  });

  it("a kind declares the runtime, and a docker kind needs an image", () => {
    const ok = parseWorkers('[kind."pi-docker"]\ncommand = ["worker-runner"]\nruntime = "docker"\nimage = "img:1"\nmounts = ["/a:/a"]\ncpus = "4"\n');
    expect(ok["pi-docker"]).toMatchObject({ runtime: "docker", image: "img:1", cpus: "4" });
    expect(() => parseWorkers('[kind."x"]\ncommand = ["c"]\nruntime = "docker"\n')).toThrow(/needs the worker image/);
    expect(() => parseWorkers('[kind."x"]\ncommand = ["c"]\nruntime = "podman"\n')).toThrow(/must be tmux or docker/);
    // tmux stays the default and its config is unchanged
    expect(parseWorkers('[kind."x"]\ncommand = ["c"]\n')["x"].runtime).toBeUndefined();
  });

  it("the slot mount is the same absolute path on both sides", () => {
    const mounts = mountsFor({ command: ["c"], env: {}, runtime: "docker", image: "i", mounts: ["/host/kache:/host/kache"] }, "/home/agent/projects/workers/w4");
    expect(mounts).toEqual(["/home/agent/projects/workers/w4:/home/agent/projects/workers/w4", "/host/kache:/host/kache"]);
  });
});
