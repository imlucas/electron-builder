// TEMPORARY (tmp/ci-updater-e2e-per-machine only, never merged): observes where a per-machine NSIS install leaves the installer copy that
// electron-updater uses as its differential base, when the account that installs is not the account that runs the app.
import { spawnSync } from "child_process"
import { randomBytes } from "crypto"
import { Arch } from "electron-builder"
import { appendFileSync, rmSync } from "fs"
import { copy, existsSync, mkdirp, outputFile, readdirSync, readFileSync, statSync } from "fs-extra"
import path from "path"
import { TestContext } from "vitest"
import { NEW_VERSION_NUMBER, OLD_VERSION_NUMBER } from "../helpers/updaterTestUtil"
import { isElevatedWindowsSession } from "../helpers/windowsSignedFixture"
import { NSIS_VERSIONS, WIN_CODE_SIGN_VERSIONS, latestToolsetVersion } from "../../vitest-scripts/runtime-tests/generate-toolset-versions"
import { cleanupWindowsNative, installWindowsNative, UPDATER_STORE_DIR_NAME, windowsLocalAppData } from "./blackboxInstallWindows"
import { ApplicationUpdatePaths, doBuild, optionsForFlakyE2E, runTestWithinServer, withEmptyUpdaterCaches, writeServedUpdateConfig } from "./blackboxUpdateHelpers"

const OBS_DIR = "C:\\ProgramData\\eb-obs"
const OBS_LOG = path.join(OBS_DIR, "observation.log")
const USER = "ebobsuser"

const lines: Array<string> = []
function note(message: string): void {
  const line = `[OBS] ${message}`
  console.log(line)
  lines.push(line)
  try {
    appendFileSync(OBS_LOG, line + "\n")
  } catch {
    // the directory is created first thing
  }
}

function run(file: string, args: Array<string>, timeout = 5 * 60 * 1000): string {
  // without the PSModulePath of the PowerShell 7 that started the job, Windows PowerShell loads its own modules
  const env = { ...process.env }
  delete env.PSModulePath
  const result = spawnSync(file, args, { encoding: "utf8", timeout, windowsHide: true, env })
  const text = `exit=${result.status}${result.error ? ` error=${result.error.message}` : ""}\n${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
  return text
}

function ps(script: string, timeout = 5 * 60 * 1000): string {
  // as runPowerShell in windowsSignedFixture.ts: the Security module by its path, and a failed statement ends the script
  const full = `$ErrorActionPreference = 'Stop'; Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Security"; ${script}`
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-EncodedCommand", Buffer.from(full, "utf16le").toString("base64")], timeout)
}

function listDir(label: string, dir: string): void {
  if (!existsSync(dir)) {
    note(`${label}: ${dir} does NOT exist`)
    return
  }
  const walk = (current: string, depth: number): Array<string> => {
    let names: Array<string>
    try {
      names = readdirSync(current)
    } catch (e: any) {
      return [`${current}: <${e.code}>`]
    }
    return names.flatMap(name => {
      const full = path.join(current, name)
      try {
        const info = statSync(full)
        return info.isDirectory() && depth < 2 ? [`${full}\\`, ...walk(full, depth + 1)] : [`${full} (${info.size} bytes)`]
      } catch (e: any) {
        return [`${full}: <${e.code}>`]
      }
    })
  }
  note(`${label}: ${dir} exists:\n    ${walk(dir, 0).join("\n    ") || "(empty)"}`)
}

function listCaches(label: string): void {
  listDir(`${label} / installing admin (${process.env.USERNAME})`, path.join(windowsLocalAppData(), UPDATER_STORE_DIR_NAME))
  listDir(`${label} / second user`, `C:\\Users\\${USER}\\AppData\\Local\\${UPDATER_STORE_DIR_NAME}`)
  listDir(`${label} / SYSTEM`, `C:\\Windows\\System32\\config\\systemprofile\\AppData\\Local\\${UPDATER_STORE_DIR_NAME}`)
  listDir(`${label} / SYSTEM (SysWOW64 view)`, `C:\\Windows\\SysWOW64\\config\\systemprofile\\AppData\\Local\\${UPDATER_STORE_DIR_NAME}`)
}

const toolsets = { winCodeSign: latestToolsetVersion(WIN_CODE_SIGN_VERSIONS), nsis: latestToolsetVersion(NSIS_VERSIONS) }

describe.heavy.ifWindows("observation", optionsForFlakyE2E, () => {
  test("per-machine install by another account than the one that runs the app", { ...optionsForFlakyE2E, retry: 0, timeout: 40 * 60 * 1000 }, async (context: TestContext) => {
    if (!(await isElevatedWindowsSession())) {
      context.skip()
      return
    }
    const { expect, tmpDir } = context
    await mkdirp(OBS_DIR)
    note(`whoami: ${run("whoami", ["/all"]).slice(0, 3000)}`)
    note(`session: ${ps("(Get-Process -Id $PID).SessionId; [Environment]::UserInteractive; query session 2>&1 | Out-String")}`)

    const outDirs: Array<ApplicationUpdatePaths> = []
    await doBuild(expect, outDirs, "nsis", Arch.x64, tmpDir, true, { toolsets, nsis: { perMachine: true } }, [OLD_VERSION_NUMBER, NEW_VERSION_NUMBER])

    // upper, lower, digit and symbol: meets the default complexity policy, 14 characters (net user asks for confirmation above that); generated at runtime and never printed
    const password = `Eb1!${randomBytes(5).toString("hex")}`
    note(`net user /add: ${run("net", ["user", USER, password, "/add"])}`)
    try {
      await withEmptyUpdaterCaches(async () => {
        // ---- A: install as the runner's (elevated) admin account
        const appPath = await installWindowsNative(outDirs[0].dir, true)
        note(`installed as admin: ${appPath} exists=${existsSync(appPath)}`)
        listCaches("after install as admin")

        // ---- B: uninstall, install as SYSTEM through a scheduled task
        await cleanupWindowsNative(true)
        await withEmptyUpdaterCachesNoop()
        const systemInstaller = path.join(OBS_DIR, "TestApp Setup.exe")
        await copy(path.join(outDirs[0].dir, "TestApp Setup.exe"), systemInstaller)
        note(
          `install as SYSTEM: ${ps(
            [
              `$a = New-ScheduledTaskAction -Execute '${systemInstaller}' -Argument '/S'`,
              `$p = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -RunLevel Highest`,
              `Register-ScheduledTask -TaskName 'EBObsSystemInstall' -Action $a -Principal $p -Force | Out-Null`,
              `Start-ScheduledTask -TaskName 'EBObsSystemInstall'`,
              `$dl = [DateTime]::Now.AddMinutes(4)`,
              `Start-Sleep -Seconds 3`,
              `while ((Get-ScheduledTask -TaskName 'EBObsSystemInstall').State -eq 'Running') { if ([DateTime]::Now -gt $dl) { 'TIMEOUT'; break }; Start-Sleep -Seconds 2 }`,
              `(Get-ScheduledTaskInfo -TaskName 'EBObsSystemInstall' | Format-List LastRunTime,LastTaskResult | Out-String)`,
              `Unregister-ScheduledTask -TaskName 'EBObsSystemInstall' -Confirm:$false`,
            ].join("; ")
          )}`
        )
        note(`installed as SYSTEM: ${appPath} exists=${existsSync(appPath)}`)
        listCaches("after install as SYSTEM")

        // ---- C: run the app (installed by SYSTEM) as the second, standard user and let it try to update
        await runTestWithinServer(async (rootDirectory, _updateConfigPath, serverConfig, servers) => {
          await copy(outDirs[1].dir, rootDirectory, { recursive: true, overwrite: true })
          const configPath = path.join(OBS_DIR, "app-update.yml")
          await writeServedUpdateConfig(configPath, { ...serverConfig, updaterCacheDirName: UPDATER_STORE_DIR_NAME })
          const appLog = path.join(OBS_DIR, "app.log")
          const runCmd = path.join(OBS_DIR, "run.cmd")
          await outputFile(
            runCmd,
            [
              "@echo off",
              "set AUTO_UPDATER_TEST=1",
              `set AUTO_UPDATER_TEST_CONFIG_PATH=${configPath}`,
              "set AUTO_UPDATER_TEST_DEBUG_LOG=true",
              `echo whoami: > "${appLog}"`,
              `whoami /groups >> "${appLog}" 2>&1`,
              `echo LOCALAPPDATA=%LOCALAPPDATA% >> "${appLog}"`,
              `"${appPath}" >> "${appLog}" 2>&1`,
              `echo APP_EXIT=%ERRORLEVEL% >> "${appLog}"`,
              "",
            ].join("\r\n")
          )
          note(`icacls: ${run("icacls", [OBS_DIR, "/grant", `${USER}:(OI)(CI)M`, "/T"]).slice(0, 500)}`)
          const passwordFile = path.join(await tmpDir.getTempDir({ prefix: "obs" }), "p.txt")
          await outputFile(passwordFile, password)
          const started = ps(
            [
              `$sec = ConvertTo-SecureString (Get-Content -Raw '${passwordFile}') -AsPlainText -Force`,
              `$cred = New-Object System.Management.Automation.PSCredential('${USER}', $sec)`,
              `try { $proc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','"${runCmd}"' -Credential $cred -WorkingDirectory '${OBS_DIR}' -LoadUserProfile -PassThru; 'STARTED pid=' + $proc.Id; if ($proc.WaitForExit(240000)) { 'EXITED code=' + $proc.ExitCode } else { 'STILL RUNNING after 240 s' } } catch { 'START FAILED: ' + $_.Exception.Message }`,
              `'--- processes ---'`,
              `Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'TestApp|elevate|consent|Setup' } | ForEach-Object { $o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner; $_.Name + ' pid=' + $_.ProcessId + ' owner=' + $o.User + ' session=' + $_.SessionId + ' cmd=' + $_.CommandLine }`,
            ].join("; "),
            6 * 60 * 1000
          )
          note(`run as second user: ${started}`)
          await servers.feed.settled().catch(() => undefined)
          note(`feed requests: ${JSON.stringify(servers.feed.requests.map(it => `${it.status} ${it.pathname} ${it.headerNames.includes("range") ? "(range)" : ""}`))}`)
          note(`app log of the second user:\n${existsSync(appLog) ? readFileSync(appLog, "utf8") : "(no log)"}`)
          for (const image of ["TestApp.exe", "elevate.exe", "TestApp Setup.exe", "consent.exe"]) {
            note(`taskkill ${image}: ${run("taskkill", ["/F", "/T", "/IM", image]).slice(0, 300)}`)
          }
          listCaches("after the update attempt of the second user")
          note(`installed version after the attempt: ${ps(`(Get-Item '${appPath}').VersionInfo.ProductVersion`)}`)
        })
      })
    } finally {
      await cleanupWindowsNative(true).catch((e: any) => note(`cleanup failed: ${e.message}`))
      note(`net user /delete: ${run("net", ["user", USER, "/delete"])}`)
      note(
        `remove profile: ${ps(`Get-CimInstance Win32_UserProfile | Where-Object { $_.LocalPath -like '*\\${USER}' } | Remove-CimInstance -ErrorAction SilentlyContinue; 'done'`)}`
      )
    }
    expect(lines.length).toBeGreaterThan(0)
  })
})

/** The cache of the admin is listed as it is; nothing to empty between the installs but what the uninstaller leaves. */
async function withEmptyUpdaterCachesNoop(): Promise<void> {
  listDir("admin cache after the uninstall (kept by the uninstaller)", path.join(windowsLocalAppData(), UPDATER_STORE_DIR_NAME))
  // removed so that the SYSTEM install shows what it writes
  rmSync(path.join(windowsLocalAppData(), UPDATER_STORE_DIR_NAME), { recursive: true, force: true })
}
