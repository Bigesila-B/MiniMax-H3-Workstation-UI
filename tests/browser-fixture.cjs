// All browser suites share this disposable loopback server. Never copy project-local settings.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { once } = require("node:events");
const { spawn, execFileSync } = require("node:child_process");
const { setTimeout: wait } = require("node:timers/promises");

function createFixture({ collectPerformance = false } = {}) {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "h3-browser-"));
  let child, base;

  function cleanup() {
    const target = fs.realpathSync(dir);
    if (target !== dir || path.dirname(target) !== parent || !path.basename(target).startsWith("h3-browser-")) {
      throw new Error("Unexpected test directory");
    }
    fs.rmSync(target, {recursive:true, force:true, maxRetries:5});
  }

  try {
    execFileSync("powershell", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "new-fixture.ps1"),
      "-Destination", dir, ...(collectPerformance ? ["-CollectPerformance"] : []),
    ], {windowsHide:true});
  } catch (error) { cleanup(); throw error; }

  async function start({ config = path.join(dir, "config.json"), errors = [] } = {}) {
    const probe = net.createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    base = "http://127.0.0.1:" + port;
    child = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "server.ps1"], {
      cwd:dir, windowsHide:true, stdio:["ignore","ignore","pipe"],
      env:{...process.env, WORKSTATION_LOCAL_ONLY:"1", WORKSTATION_PORT:String(port),
        WORKSTATION_AI_CONFIG:config, WORKSTATION_LORA_DATA:path.join(dir, "library")}
    });
    child.stderr.on("data", data => errors.push(String(data).slice(0,280)));
    for (let i = 0; i < 90; i++) {
      if (child.exitCode !== null) throw new Error("Test workstation exited. " + errors.join(" "));
      if (await fetch(base, {signal:AbortSignal.timeout(1500)}).then(r => r.ok).catch(() => false)) return base;
      await wait(200);
    }
    throw new Error("Test workstation did not start");
  }

  async function close() {
    if (child && child.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit");
      if (collectPerformance) {
        await fetch(base + "/test/exit", {signal:AbortSignal.timeout(3000)}).catch(() => {});
        await Promise.race([exited, wait(6500, null, {ref:false})]);
      }
      if (child.exitCode === null && !child.signalCode) child.kill();
      await exited;
    }
    cleanup();
  }
  return {dir, start, close};
}
module.exports = {createFixture};
