// Build the desktop app's Windows installer:  npm run installer   (from the repository root)
//
//   1. the packed AgentMesh (scripts/pack.mjs: one-file CLI + daemon, launcher, cockpit) is staged in
//      packages/desktop/build/agentmesh/, with its one native dependency (better-sqlite3) installed there
//   2. this Node's own executable is copied next to it as node.exe: the installed app runs AgentMesh on it, so
//      nothing else has to be installed, and no program the daemon starts inherits Electron-as-Node
//   3. electron-builder makes packages/desktop/release/AgentMesh-Setup-<version>.exe (NSIS, per user, not signed)
//
// The staged AgentMesh is started once before packaging, so a broken bundle never becomes an installer.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import builder from 'electron-builder';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(desktop, '..', '..');
if (process.platform !== 'win32') throw new Error('The installer is built on Windows (it bundles this Node as node.exe).');
if (!existsSync(join(desktop, 'dist', 'main.js')) || !existsSync(join(root, 'packages/cli/dist/index.js'))) throw new Error('Run "npm run build" first.');

// 1. The packed AgentMesh.
execFileSync(process.execPath, [join(root, 'scripts', 'pack.mjs')], { cwd: root, stdio: 'inherit' });
const packed = join(root, 'release', 'agentmesh');
const version = JSON.parse(readFileSync(join(packed, 'package.json'), 'utf8')).version;
const stage = join(desktop, 'build', 'agentmesh');
rmSync(join(desktop, 'build'), { recursive: true, force: true });
rmSync(join(desktop, 'release'), { recursive: true, force: true });
cpSync(packed, stage, { recursive: true });
// Install exactly what the repository's lockfile was tested with, not whatever a "^" range allows today:
// each dependency at its locked version, and their own dependencies pinned through overrides.
{
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages;
  const pkgPath = join(stage, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const locked = (name) => {
    const v = lock[`node_modules/${name}`]?.version;
    if (!v) throw new Error(`${name} is not in package-lock.json; run npm install at the repository root`);
    return v;
  };
  const overrides = {};
  const walk = (name) => {
    for (const dep of Object.keys({ ...lock[`node_modules/${name}`]?.dependencies, ...lock[`node_modules/${name}`]?.optionalDependencies })) {
      if (overrides[dep] || pkg.dependencies[dep]) continue;
      overrides[dep] = locked(dep);
      walk(dep);
    }
  };
  for (const name of Object.keys(pkg.dependencies ?? {})) pkg.dependencies[name] = locked(name);
  for (const name of Object.keys(pkg.dependencies ?? {})) walk(name);
  pkg.overrides = overrides;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  console.log('Pinned:', pkg.dependencies, overrides);
}
// One fixed command string: npm is a .cmd shim on Windows, which only runs through a shell.
const install = spawnSync('npm install --omit=dev --no-package-lock --no-audit --no-fund', { cwd: stage, stdio: 'inherit', shell: true });
if (install.status !== 0) throw new Error('npm install in the staged AgentMesh failed');
// The database engine brings its C source (for compiling) and ready-made builds for every system; this app needs
// only the Windows x64 one. The check below opens a database after this, so a wrong cut fails the build.
const sqlite = join(stage, 'node_modules', 'better-sqlite3');
for (const part of ['deps', 'src']) rmSync(join(sqlite, part), { recursive: true, force: true });
for (const f of readdirSync(join(sqlite, 'prebuilds'))) if (f !== 'win32-x64.node') rmSync(join(sqlite, 'prebuilds', f));

// 2. Its own Node.
cpSync(process.execPath, join(stage, 'node.exe'));
/** Start AgentMesh as the installed app will, and open a database with it (--version alone never loads the engine). */
function proveWorks(home, label) {
  const node = join(home, 'node.exe');
  const run = (args) => spawnSync(node, args, { encoding: 'utf8', windowsHide: true });
  const v = run([join(home, 'bin', 'agentmesh.mjs'), '--version']);
  if (v.status !== 0 || !v.stdout.includes(version)) throw new Error(`${label}: AgentMesh does not start: ${v.stderr || v.stdout}`);
  const db = run(['-e', "const D = require(process.argv[1]); const d = new D(':memory:'); d.prepare('select 1').get(); d.close()", join(home, 'node_modules', 'better-sqlite3')]);
  if (db.status !== 0) throw new Error(`${label}: the database engine does not load: ${db.stderr}`);
}
proveWorks(stage, 'staged');
console.log(`Staged AgentMesh ${version} with Node ${process.versions.node}.`);

// 3. The installer.
const electronVersion = JSON.parse(readFileSync(join(root, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
await builder.build({
  projectDir: desktop,
  targets: builder.Platform.WINDOWS.createTarget(['nsis'], builder.Arch.x64),
  config: {
    appId: 'dev.agentmesh.desktop',
    productName: 'AgentMesh',
    copyright: 'MIT License',
    electronVersion,
    extraMetadata: { version },
    directories: { output: 'release', buildResources: 'static' },
    files: ['dist/**/*.js', 'dist/**/*.cjs', 'static/**/*', 'package.json', '!dist/**/*.test.*'],
    extraResources: [{ from: 'build/agentmesh', to: 'agentmesh', filter: ['**/*'] }],
    // electron-builder never copies a node_modules folder as a resource (it collects dependencies its own way), so
    // AgentMesh's are copied into the packed app here, before the installer is made.
    afterPack: async (context) => cpSync(join(stage, 'node_modules'), join(context.appOutDir, 'resources', 'agentmesh', 'node_modules'), { recursive: true }),
    // The app itself has no dependencies; AgentMesh's are already in build/agentmesh.
    npmRebuild: false,
    nodeGypRebuild: false,
    win: { icon: 'static/icon.png', artifactName: 'AgentMesh-Setup-${version}.${ext}' },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: 'AgentMesh',
      // Projects and their daemons live outside the app; uninstalling leaves them alone.
      deleteAppDataOnUninstall: false,
    },
  },
});
proveWorks(join(desktop, 'release', 'win-unpacked', 'resources', 'agentmesh'), 'packaged');
console.log(`Built packages/desktop/release/AgentMesh-Setup-${version}.exe (not signed: Windows warns before the first start).`);
