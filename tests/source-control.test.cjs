const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { compileFunction } = require("node:vm");

process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = "1";

class ModalContent {
  buttons = new Map();
  inputs = [];
  empty() { this.buttons.clear(); this.inputs.length = 0; }
  createDiv() { return this; }
  createEl(tag, options) {
    if (tag === "pre") return this;
    const element = { addClass() {}, setText() {} };
    if (tag === "input") this.inputs.push(element);
    if (tag === "button") this.buttons.set(options.text, element);
    return element;
  }
}

const obsidian = {
  Platform: { isDesktopApp: true },
  FileSystemAdapter: class {}, ItemView: class {}, PluginSettingTab: class {}, Notice: class {},
  Plugin: class {
    commands = new Map();
    addCommand(command) { this.commands.set(command.id, command); }
    registerView(type, factory) { this.createView = factory; }
    addStatusBarItem() { return { addClass() {}, setText() {} }; }
    addRibbonIcon() {} addSettingTab() {} registerEvent() {} registerInterval() {}
    async loadData() { return null; }
  },
  Modal: class {
    constructor(app) { this.app = app; }
    contentEl = new ModalContent();
    titleEl = { setText() {} };
    open() { this.app.modal = this; this.ready = this.onOpen(); }
    close() { this.closed = true; }
  }
};
const bundle = { exports: {} };
compileFunction(fs.readFileSync(require.resolve("../main.js"), "utf8"), ["module", "require", "window"])(
  bundle, id => id === "obsidian" ? obsidian : require(id), { setInterval() { return 1; } }
);

async function loadPlugin() {
  const plugin = new bundle.exports.default();
  plugin.app = {
    vault: { adapter: {}, on() {} },
    workspace: { on() {}, getActiveFile: () => null, getLeavesOfType: () => [] }
  };
  await plugin.onload();
  return plugin;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function repository(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gitus-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-qb", "main");
  git(root, "config", "user.name", "GitUS Test");
  git(root, "config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(root, "note.md"), "base\n");
  git(root, "add", "note.md");
  git(root, "commit", "-qm", "base");
  return root;
}

function addRemote(root) {
  const remote = path.join(root, ".git", "upstream.git");
  git(root, "init", "--bare", "-q", remote);
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-qu", "origin", "main");
  return remote;
}

for (const location of ["the vault", "an external repository"]) {
  test(`a stale conflict preview in ${location} reloads before staging`, async t => {
    const root = repository(t);
    const file = path.join(root, "note.md");
    git(root, "switch", "-qc", "topic");
    fs.writeFileSync(file, "topic\n");
    git(root, "commit", "-qam", "topic");
    git(root, "switch", "-q", "main");
    fs.writeFileSync(file, "ours\n");
    git(root, "commit", "-qam", "ours");
    assert.throws(() => git(root, "merge", "topic"));

    const plugin = await loadPlugin();
    let vaultWrites = 0;
    if (location === "the vault") {
      const vault = plugin.app.vault;
      vault.adapter = new obsidian.FileSystemAdapter();
      vault.adapter.getBasePath = () => root;
      vault.getFileByPath = relative => {
        assert.equal(relative, "note.md");
        return { path: relative };
      };
      vault.process = async (note, transform) => {
        const target = path.join(root, note.path);
        const result = transform(fs.readFileSync(target, "utf8"));
        fs.writeFileSync(target, result);
        vaultWrites++;
        return result;
      };
    }
    await plugin.openConflictResolverModal(root, "note.md");
    const modal = plugin.app.modal;
    await modal.ready;
    const indexBefore = git(root, "ls-files", "-u");
    assert.ok(indexBefore);
    const oldButton = modal.contentEl.buttons.get("Accept Current (Ours)");
    fs.appendFileSync(file, "saved elsewhere\n");
    const latest = fs.readFileSync(file, "utf8");
    await oldButton.onclick();
    assert.equal(fs.readFileSync(file, "utf8"), latest);
    assert.equal(git(root, "ls-files", "-u"), indexBefore);
    assert.match(plugin.getSourceControlState().error, /review the updated file/i);
    const newButton = modal.contentEl.buttons.get("Accept Current (Ours)");
    assert.notEqual(oldButton, newButton);
    await newButton.onclick();
    assert.ok(modal.closed);
    assert.equal(vaultWrites, location === "the vault" ? 1 : 0);
    assert.equal(git(root, "show", ":note.md"), "ours\nsaved elsewhere\n");
    assert.equal(git(root, "ls-files", "-u"), "");
  });
}

test("commit and push keeps the selected repository and the other repository's draft", async t => {
  const a = repository(t);
  const b = repository(t);
  for (const root of [a, b]) addRemote(root);
  git(b, "commit", "--allow-empty", "-qm", "private to B");
  const readRemote = root => git(path.join(root, ".git", "upstream.git"), "rev-parse", "refs/heads/main");
  const oldRemoteB = readRemote(b);
  fs.appendFileSync(path.join(a, "note.md"), "A only\n");
  git(a, "add", "note.md");

  const plugin = await loadPlugin();
  await plugin.selectRepo(a);
  const view = plugin.createView({});
  view.commitDrafts.set(a, "commit A");
  view.commitDrafts.set(b, "draft B");
  const commit = plugin.commitWithMessage.bind(plugin);
  plugin.commitWithMessage = async (root, message) => {
    await plugin.selectRepo(b);
    view.commitInputEl = { value: "draft B" };
    return commit(root, message);
  };
  await view.commitDraft(a, true);

  assert.equal(git(a, "log", "-1", "--format=%s").trim(), "commit A");
  assert.equal(readRemote(a), git(a, "rev-parse", "HEAD"));
  assert.equal(readRemote(b), oldRemoteB);
  assert.notEqual(readRemote(b), git(b, "rev-parse", "HEAD"));
  assert.equal(view.commitDrafts.has(a), false);
  assert.equal(view.commitDrafts.get(b), "draft B");
  assert.equal(view.commitInputEl.value, "draft B");
});

test("a staged addition deleted on disk can still be committed", async t => {
  const root = repository(t);
  const plugin = await loadPlugin();
  const file = path.join(root, "new.md");
  fs.writeFileSync(file, "staged copy\n");
  git(root, "add", "new.md");
  fs.unlinkSync(file);
  const { status } = await plugin.getRepoSnapshot(root);
  assert.deepEqual([status.staged, status.unstaged, status.conflicts], [1, 1, 0]);
  assert.ok(await plugin.commitWithMessage(root, "commit staged copy"));
  assert.equal(git(root, "show", "HEAD:new.md"), "staged copy\n");
  assert.equal(fs.existsSync(file), false);
});

test("working and staged rows use the correct paths for a staged rename plus edits", async t => {
  const root = repository(t);
  git(root, "mv", "note.md", "new name.md");
  fs.appendFileSync(path.join(root, "new name.md"), "edited\n");
  const plugin = await loadPlugin();
  const view = plugin.createView({});
  const { changes } = await plugin.getRepoSnapshot(root);
  const rows = view.buildDisplayChanges(changes);
  const working = rows.find(row => row.mode === "unstaged");
  const staged = rows.find(row => row.mode === "staged");
  assert.equal(working.originalPath, undefined);
  assert.equal(staged.originalPath, "note.md");
  assert.ok(await plugin.stageRepoFile(root, working.path, working.originalPath));
  assert.equal(git(root, "show", ":new name.md"), "base\nedited\n");
  assert.ok(await plugin.unstageRepoFile(root, staged.path, staged.originalPath));
  assert.equal(git(root, "diff", "--cached"), "");
});

test("pull and push commands wait for confirmation on a dirty tree", async t => {
  const root = repository(t);
  const remote = addRemote(root);
  const plugin = await loadPlugin();
  await plugin.selectRepo(root);
  const push = plugin.commands.get("push-current-repo").callback;
  const pull = plugin.commands.get("pull-current-repo").callback;
  const base = git(root, "rev-parse", "HEAD");
  git(root, "commit", "--allow-empty", "-qm", "outgoing");
  const outgoing = git(root, "rev-parse", "HEAD");
  fs.appendFileSync(path.join(root, "note.md"), "local edit\n");

  await push();
  await plugin.app.modal.contentEl.buttons.get("Cancel").onclick();
  assert.equal(git(remote, "rev-parse", "main"), base);
  await push();
  await plugin.app.modal.contentEl.buttons.get("Continue").onclick();
  assert.equal(git(remote, "rev-parse", "main"), outgoing);

  git(root, "switch", "-qc", "upstream-update");
  git(root, "commit", "--allow-empty", "-qm", "incoming");
  git(root, "push", "-q", "origin", "HEAD:main");
  git(root, "switch", "-q", "main");
  await pull();
  assert.equal(git(root, "rev-parse", "HEAD"), outgoing);
  await plugin.app.modal.contentEl.buttons.get("Continue").onclick();
  assert.equal(git(root, "rev-parse", "HEAD"), git(remote, "rev-parse", "main"));
  assert.equal(fs.readFileSync(path.join(root, "note.md"), "utf8"), "base\nlocal edit\n");
});

test("hunk selection stages and unstages only the chosen edits", async t => {
  const root = repository(t);
  const file = path.join(root, "note.md");
  const base = Array.from({ length: 24 }, (_, i) => `line ${i + 1}\n`).join("");
  const firstEdit = base.replace("line 2\n", "first edit\n");
  const bothEdits = firstEdit.replace("line 23\n", "second edit\n");
  fs.writeFileSync(file, base);
  git(root, "commit", "-qam", "two sections");
  fs.writeFileSync(file, bothEdits);
  const plugin = await loadPlugin();

  async function applySelection(exclude, label) {
    const modal = plugin.app.modal;
    assert.equal(modal.contentEl.inputs.length, 2);
    const checkbox = modal.contentEl.inputs[exclude];
    checkbox.checked = false;
    checkbox.onchange();
    await modal.contentEl.buttons.get(label).onclick();
    assert.ok(modal.closed, plugin.getSourceControlState().error);
    assert.equal(git(root, "show", ":note.md"), firstEdit);
    assert.equal(fs.readFileSync(file, "utf8"), bothEdits);
  }
  await plugin.openHunkStageModal(root, "note.md");
  await applySelection(1, "Stage Selected");
  git(root, "add", "note.md");
  await plugin.openHunkUnstageModal(root, "note.md");
  await applySelection(0, "Unstage Selected");
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

for (const switchRepo of [false, true]) {
  test(switchRepo ? "a late refresh from the previous repo stays hidden" :
    "a slow refresh publishes even when more refreshes are queued", async () => {
    const plugin = await loadPlugin();
    const started = deferred();
    const finish = deferred();
    const finishNext = deferred();
    let active = "A";
    let scans = 0;
    plugin.resolveActiveRepoRoot = async () => active;
    plugin.getRepoSnapshot = async root => {
      if (++scans === 1) {
        started.resolve();
        await finish.promise;
      } else {
        await finishNext.promise;
      }
      return { repoRoot: root, repoName: root, status: { branch: "main" }, changes: [] };
    };
    const first = plugin.refreshContext();
    await started.promise;
    if (switchRepo) active = "B";
    const updates = Array.from({ length: 5 }, () => plugin.refreshContext());
    finish.resolve();
    await first;
    assert.equal(plugin.getSourceControlState().snapshot?.repoRoot, switchRepo ? undefined : "A");
    finishNext.resolve();
    await Promise.all(updates);
    assert.equal(plugin.getSourceControlState().snapshot.repoRoot, active);
    assert.equal(scans, 2);
  });
}
