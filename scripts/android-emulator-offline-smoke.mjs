/**
 * Phase 66: runtime smoke on an ACTUAL Android emulator WebView, not Chrome.
 *
 * The APK is installed BEFORE any page load and wireless networks are
 * disabled. Debug-only WebView DevTools is reached through ADB's local socket.
 * This tests Android WebViewAssetLoader, first render, offline GIF/SVG decode,
 * hash navigation, profile persistence, and IndexedDB Blob local playback.
 *
 * Requires: GitHub Actions Android emulator, Node 22+, adb and a debug APK.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { DevTools } from "./android-devtools.mjs";

const APK = process.argv[2] || "android-offline/app/build/outputs/apk/debug/app-debug.apk";
const PACKAGE = "com.aurafit.offline";
const LOCAL_HOST = "appassets.androidplatform.net";
const PORT = 19229;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function adb(...args) {
  try {
    return execFileSync("adb", args, { encoding: "utf8", timeout: 40_000 }).trim();
  } catch (error) {
    throw new Error("ADB command failed: " + args.join(" ") + ": " + String(error));
  }
}
function inspectLog() {
  try {
    return execFileSync("adb", ["logcat","-d","-t","400","-s","chromium:E","AndroidRuntime:E"],
      { encoding:"utf8", timeout: 30_000 }).slice(-4000);
  } catch { return "(no logcat)"; }
}

async function waitFor(check, label, attempts = 85, every = 150) {
  let last;
  for (let i=0; i<attempts; i++) {
    try {
      const outcome = await check();
      if (outcome === true) return;
      last = outcome;
    } catch (error) { last = String(error); }
    await sleep(every);
  }
  throw new Error("Android emulator check timed out: " + label +
    ", last=" + (JSON.stringify(last) ?? String(last)).slice(0,550));
}

async function connectWebView() {
  for (let attempt=0; attempt<75; attempt++) {
    let pid = 0;
    try {
      pid = Number(adb("shell","pidof",PACKAGE).split(/\s+/)[0]);
    } catch {
      // Android may still be spawning the WebView process.
    }
    if (pid > 1) {
      const forward = spawnSync("adb", [
        "forward","tcp:"+PORT,"localabstract:webview_devtools_remote_"+pid,
      ], { encoding:"utf8",timeout:12_000 });
      if (forward.status === 0) {
        try {
          const response = await fetch("http://127.0.0.1:"+PORT+"/json/list", {
            signal:AbortSignal.timeout(2500),
          });
          if (response.ok) {
            const pages = await response.json();
            const page = pages.find((entry) => entry.type === "page" &&
              entry.webSocketDebuggerUrl &&
              entry.url?.startsWith("https://" + LOCAL_HOST + "/assets/web/index.html"));
            if (page) {
              // WebView reports its loopback CDP URL with host localhost or
              // 127.0.0.1, depending on Android System WebView revision.
              const endpoint = new URL(page.webSocketDebuggerUrl);
              endpoint.hostname = "127.0.0.1";
              endpoint.port = String(PORT);
              const client = new DevTools(endpoint.href);
              try { await client.open(); }
              catch (error) { client.close(); throw error; }
              return client;
            }
          }
        } catch {}
      }
    }
    await sleep(300);
  }
  throw new Error("Debuggable Android WebView did not expose a local asset document. " +
    inspectLog());
}

async function openApp() {
  const launch = adb("shell","am","start","-n",PACKAGE+"/.OfflineActivity");
  assert(!/Error:|Exception:/i.test(launch), "Offline app did not start: "+launch);
  return await connectWebView();
}

async function testExercise(cdp, slug, expectedLatin, expectedMode, assetKind) {
  await cdp.js("location.hash = '#/exercise/" + slug + "'; true");
  await waitFor(async () => await cdp.js(
    "(() => { const latin=document.querySelector('section p[dir=ltr]')?.innerText; "+
    "const player=document.querySelector('[data-exercise-media-mode]'); "+
    "const img=player?.querySelector('img'); return latin === "+
    JSON.stringify(expectedLatin) + " && player?.dataset.exerciseMediaMode === "+
    JSON.stringify(expectedMode) + " && img?.complete && img?.naturalWidth > 0 && "+
    "img.currentSrc.includes('/assets/web/media/" + assetKind + "/'); })()"
  ), slug+" image decoding on real Android WebView",70,200);
}

async function run() {
  console.log("Installing standalone offline APK on Android emulator: "+APK);
  adb("install","-r",APK);
  const permission = adb("shell","dumpsys","package",PACKAGE);
  assert(!permission.includes("android.permission.INTERNET: granted=true"),
    "APK must not request network capability");
  adb("shell","svc","wifi","disable");
  adb("shell","svc","data","disable");
  // Android 15 denies ACTION_AIRPLANE_MODE broadcasts sent by the shell
  // UID. Disabling both radios through svc is permitted and provides the
  // offline condition; the APK independently has NO INTERNET permission.
  // Do not fail the test on a protected system broadcast.
  console.log("Network disabled: Wi-Fi and mobile data off; APK has no INTERNET permission.");
  adb("logcat","-c");
  let cdp = await openApp();
  try {
    await waitFor(async () => await cdp.js(
      "document.readyState === 'complete' && !!document.querySelector('#root') && "+
      "document.body.innerText.length > 100 && "+
      "window.__AURA_EMBEDDED_ANDROID__ === true"),
      "first-launch React boot with Android Wi-Fi and data disabled",80,200);
    const view = await cdp.js("location.href");
    assert(view.startsWith("https://"+LOCAL_HOST+"/assets/web/index.html"),
      "WebView unexpectedly loaded a remote site: "+view);
    console.log("PASS: first Android WebView launch, local React shell, both radios disabled");

    await testExercise(cdp,"bench-press","Bench Press","approved-gif","gifs");
    await testExercise(cdp,"plank","Plank","frame","frames");
    console.log("PASS: source-matched GIF and SVG frame decoding from APK");

    await cdp.js("location.hash = '#/exercises'; true");
    await waitFor(async () => await cdp.js("document.body.innerText.includes('مكتبة التمارين')"),
      "exercise catalog",40);
    await cdp.js("location.hash = '#/builder'; true");
    await waitFor(async () => await cdp.js("document.body.innerText.includes('ابنِ جلستك')"),
      "custom training builder",40);
    await cdp.js("location.hash = '#/profile'; true");
    await waitFor(async () => await cdp.js("document.body.innerText.includes('ملف التدريب')"),
      "local profile",40);
    console.log("PASS: exercise library, custom builder, profile navigation");

    const sentinel="aura.emulator.real-webview-check";
    await cdp.js("localStorage.setItem(" + JSON.stringify(sentinel) +
      ", 'survives-restart'); true");
    // Simulate an imported GIF in the real Android IndexedDB Blob store.
    // Native file-picker selection is separately exercised in Chromium CI;
    // this verifies the Android media engine can persist and replay a Blob.
    await cdp.js("(async () => { "+
      "const gif=await (await fetch('/assets/web/media/gifs/bench-press.gif')).blob();"+
      "const db=await new Promise((ok,bad)=>{"+
      "const r=indexedDB.open('aura-fit-local-exercise-motion',1);"+
      "r.onupgradeneeded=()=>r.result.createObjectStore('motions',{keyPath:'exerciseId'});"+
      "r.onsuccess=()=>ok(r.result);r.onerror=()=>bad(r.error);});"+
      "await new Promise((ok,bad)=>{const tx=db.transaction('motions','readwrite');"+
      "tx.objectStore('motions').put({exerciseId:'bench-press',kind:'gif',"+
      "blob:gif,fileName:'bench-press.gif',storedAt:Date.now()});"+
      "tx.oncomplete=ok;tx.onerror=()=>bad(tx.error);});db.close();return true;})()");
    await cdp.js("location.hash = '#/exercise/bench-press'; true");
    await waitFor(async () => await cdp.js(
      "(() => {const p=document.querySelector('[data-exercise-media-mode=local-gif]');"+
      "const img=p?.querySelector('img'); return !!(img?.complete && img?.naturalWidth > 0);})()"),
      "locally stored GIF playback",50);
    console.log("PASS: Android IndexedDB stores and plays exercise GIF Blob");

    cdp.close();
    adb("shell","am","force-stop",PACKAGE);
    await sleep(500);
    cdp=await openApp();
    await waitFor(async()=> await cdp.js(
      "localStorage.getItem("+JSON.stringify(sentinel)+") === 'survives-restart'"),
      "local profile survives force-stop/relaunch",65,200);
    await testExercise(cdp,"plank","Plank","frame","frames");
    await cdp.js("location.hash = '#/exercise/bench-press'; true");
    await waitFor(async()=>await cdp.js(
      "(() => {const p=document.querySelector('[data-exercise-media-mode=local-gif]');"+
      "const img=p?.querySelector('img'); return !!(img?.complete && img?.naturalWidth > 0);})()"),
      "Android persisted imported GIF after process restart",65,200);
    await cdp.js("(async()=>{"+
      "const db=await new Promise((ok,bad)=>{const r=indexedDB.open('aura-fit-local-exercise-motion',1);"+
      "r.onsuccess=()=>ok(r.result);r.onerror=()=>bad(r.error)});"+
      "await new Promise((ok,bad)=>{const tx=db.transaction('motions','readwrite');"+
      "tx.objectStore('motions').delete('bench-press');"+
      "tx.oncomplete=ok;tx.onerror=()=>bad(tx.error)});db.close();"+
      "localStorage.removeItem("+JSON.stringify(sentinel)+");return true;})()");

    // Verify a REAL Android package-version upgrade signed with the SAME QA
    // certificate. Data must survive package manager replacement, not merely
    // a process restart. The two APKs have increasing versionCode values.
    if (process.argv[3] && process.argv[4]) {
      const v1 = process.argv[3], v2 = process.argv[4];
      cdp.close();
      adb("uninstall", PACKAGE); // Isolated CI emulator ONLY; not a user device.
      assert(adb("install", v1).includes("Success"),
        "The first QA signed APK cannot be installed");
      cdp=await openApp();
      await waitFor(async()=>await cdp.js(
        "document.readyState === 'complete' && window.__AURA_EMBEDDED_ANDROID__ === true"),
        "first signed QA version startup");
      await cdp.js("localStorage.setItem('aura.qa.upgrade-data','preserved'); true");
      await cdp.js("(async()=>{"+
        "const gif=await (await fetch('/assets/web/media/gifs/bench-press.gif')).blob();"+
        "const db=await new Promise((ok,bad)=>{"+
        "const r=indexedDB.open('aura-fit-local-exercise-motion',1);"+
        "r.onupgradeneeded=()=>r.result.createObjectStore('motions',{keyPath:'exerciseId'});"+
        "r.onsuccess=()=>ok(r.result);r.onerror=()=>bad(r.error)});"+
        "await new Promise((ok,bad)=>{const tx=db.transaction('motions','readwrite');"+
        "tx.objectStore('motions').put({exerciseId:'bench-press',kind:'gif',blob:gif,"+
        "fileName:'bench-press.gif',storedAt:Date.now()});"+
        "tx.oncomplete=ok;tx.onerror=()=>bad(tx.error)});db.close();return true;})()");
      // Chromium batches DOM Storage writes. The in-memory setItem above
      // and the independent IndexedDB transaction do not prove that the
      // v1 sentinel reached disk. Prove both survive a separate v1 restart
      // before invoking the package manager for the upgrade.
      await sleep(6000);
      cdp.close();
      adb("shell","am","force-stop",PACKAGE);
      assert(/versionCode=10001(?:\s|$)/.test(adb("shell","dumpsys","package",PACKAGE)),
        "Unexpected package version before establishing v1 restart baseline");
      cdp=await openApp();
      await waitFor(async()=>await cdp.js(
        "document.readyState === 'complete' && window.__AURA_EMBEDDED_ANDROID__ === true"),
        "unchanged v10001 startup after pre-upgrade restart");
      await waitFor(async()=>await cdp.js(
        "localStorage.getItem('aura.qa.upgrade-data') === 'preserved'"),
        "pre-upgrade v10001 baseline: synthetic localStorage must survive restart",75,200);
      await cdp.js("location.hash = '#/exercise/bench-press'; true");
      await waitFor(async()=>await cdp.js(
        "(() => {const p=document.querySelector('[data-exercise-media-mode=local-gif]');"+
        "const img=p?.querySelector('img');return !!(img?.complete && img?.naturalWidth>0);})()"),
        "pre-upgrade v10001 baseline: synthetic IndexedDB GIF must survive restart",75,200);
      console.log("PASS: v10001 restart persisted both synthetic fixtures before package upgrade.");
      cdp.close();
      adb("shell","am","force-stop",PACKAGE);
      const installed = adb("install","-r",v2);
      assert(installed.includes("Success"), "Same-signer upgrade must install in place: "+installed);
      const metadata = adb("shell","dumpsys","package",PACKAGE);
      assert(/versionCode=10002(?:\s|$)/.test(metadata),
        "Upgrade did not increase version code to 10002");
      cdp=await openApp();
      await waitFor(async()=>await cdp.js(
        "localStorage.getItem('aura.qa.upgrade-data') === 'preserved'"),
        "localStorage persisted after v10001 -> v10002 signed upgrade",75,200);
      await cdp.js("location.hash = '#/exercise/bench-press'; true");
      await waitFor(async()=>await cdp.js(
        "(() => {const p=document.querySelector('[data-exercise-media-mode=local-gif]');"+
        "const img=p?.querySelector('img');return !!(img?.complete && img.naturalWidth>0)})()"),
        "IndexedDB GIF survived signed versionCode upgrade",75,200);
      console.log("PASS: signed Android versionCode 10001 -> 10002 in-place upgrade kept localStorage and IndexedDB video.");
      // An APK with a different certificate must be refused rather than
      // replacing the existing application and erasing its data.
      // -d suppresses versionCode downgrade rejection so this assertion
      // specifically proves the Android signature identity check, not just
      // the versionCode comparison.
      const mismatch = spawnSync("adb",["install","-r","-d",APK],{
        encoding:"utf8",timeout:30_000,
      });
      const mismatchText = String(mismatch.stdout)+" "+String(mismatch.stderr);
      assert(mismatch.status!==0 && /INSTALL_FAILED_UPDATE_INCOMPATIBLE/.test(mismatchText),
        "Expected a certificate mismatch rejection, observed: "+mismatchText.slice(0,650));
      console.log("PASS: Android rejects mismatched signer; existing local data remains untouched.");
      const sentinel = await cdp.js("localStorage.getItem('aura.qa.upgrade-data')");
      assert(sentinel === "preserved","Signer mismatch attempt modified local data.");
    }
    // Exercise the real WebView -> Java chunked binary bridge and Android
    // ACTION_CREATE_DOCUMENT picker (not a simulated Chrome download).
    await cdp.js("location.hash = '#/profile'; true");
    await waitFor(async()=>await cdp.js(
      "Boolean(document.querySelector('[data-testid=full-offline-backup]'))"),
      "full archive export panel on real Android WebView",55,200);
    const recorderReady=await cdp.js("(() => {window.__auraCancelOutcome=null;"+
      "window.addEventListener('aura-offline-archive-save-result',event=>{"+
      "const {status,bytes}=event.detail||{};window.__auraCancelOutcome={status,bytes}},{once:true});"+
      "return true})()");
    assert(recorderReady,"Could not observe the native cancellation result");
    const exported = await cdp.js("(() => {const scope=document.querySelector('[data-testid=full-offline-backup]');" +
      "const b=[...scope.querySelectorAll('button')].find(x=>x.innerText.includes('تصدير نسخة كاملة'));" +
      "if (!b) return false;b.click();return true})()");
    assert(exported,"Full backup export button is not clickable on Android");
    // Progress text changes rapidly between SHA256 hashing and native
    // chunk transfer. Test the durable SAF picker and verified result,
    // not any transient progress message that might already disappear.
    let androidDocumentPicker = false;
    for (let i=0;i<45;i++) {
      const activity = adb("shell","dumpsys","activity","activities");
      if (/topResumedActivity=.*[Dd]ocuments[Uu][Ii]|mResumedActivity.*[Dd]ocuments[Uu][Ii]|[Rr]esumed.*[Dd]ocuments[Uu][Ii]/.test(activity)) {
        androidDocumentPicker = true;
        break;
      }
      await sleep(150);
    }
    assert(androidDocumentPicker,
      "Android SAF ACTION_CREATE_DOCUMENT did not launch after writing archive");
    const notCompleted = await cdp.js(
      "document.querySelector('[data-testid=full-offline-backup]')?.innerText.includes('اكتمل حفظ الحزمة')");
    assert(!notCompleted,"False-positive archive success was shown before SAF completed");
    // Some emulator builds omit the window-focus field even while the
    // full-screen DocumentsUI save dialog is actionable. After confirming
    // its resumed activity above, also allow the live native window tree to
    // establish that it owns the enabled Save control (never dump WebView).
    const cancelPickerFile="/sdcard/aura-native-cancel-picker.xml";
    let cancelPickerEvidence="";
    await waitFor(() => {
      const windows=adb("shell","dumpsys","window","windows");
      if (/^\s*mCurrentFocus\s*[=:]\s*Window\{[^\r\n]*\b[\w.]+\.documentsui\//im.test(windows)) {
        cancelPickerEvidence="window focus";
        return true;
      }
      adb("shell","rm","-f",cancelPickerFile);
      adb("shell","uiautomator","dump",cancelPickerFile);
      const tree=adb("shell","cat",cancelPickerFile);
      const save=[...tree.matchAll(/<node\b[^>]*>/g)].some(([node])=>
        /\bpackage="[\w.]+\.documentsui"/i.test(node) &&
        /\benabled="true"/.test(node) &&
        /\b(?:text|content-desc)="(?:save|create|حفظ|إنشاء)"/i.test(node));
      if (save) cancelPickerEvidence="live native Save control";
      return save;
    },"Android DocumentsUI has focus or exposes its active native Save control before cancelling",4,200);
    console.log("Verified native DocumentsUI save picker before Back: "+cancelPickerEvidence+".");
    adb("shell","input","keyevent","4"); // Explicitly cancel first picker.
    await waitFor(() => {
      const activity=adb("shell","dumpsys","activity","activities");
      return /^\s*(?:topResumedActivity|mResumedActivity)[=:][^\r\n]*\bcom\.aurafit\.offline\/(?:com\.aurafit\.offline)?\.OfflineActivity\b/m.test(activity);
    },"AuraFit activity resumed after backing out of DocumentsUI",40,200);
    await waitFor(async()=>{
      const outcome=await cdp.js("window.__auraCancelOutcome");
      return outcome?.status==="cancelled" && outcome.bytes===0 ? true : outcome;
    },"native SAF cancellation result must report cancelled and zero bytes",40,200);
    await waitFor(async()=>await cdp.js(
      "document.querySelector('[data-testid=full-offline-backup] [role=alert]')?.innerText.includes('أُلغِي حفظ الحزمة')"),
      "Android SAF cancellation must reject full export",75,200);
    const cancelledShowsSuccess = await cdp.js(
      "document.querySelector('[data-testid=full-offline-backup]')?.innerText.includes('اكتمل حفظ الحزمة')");
    assert(!cancelledShowsSuccess,"Cancelled SAF export was incorrectly marked saved");
    console.log("PASS: native SAF cancel returns explicit failure and cannot be mistaken for a saved backup.");

    // Save a second archive through the REAL Android DocumentsUI picker.
    const second = await cdp.js("(() => {const scope=document.querySelector('[data-testid=full-offline-backup]');"+
      "const b=[...scope.querySelectorAll('button')].find(x=>x.innerText.includes('تصدير نسخة كاملة'));" +
      "if(!b)return false;b.click();return true})()");
    assert(second,"Second full backup button did not reopen Android SAF");
    await waitFor(() => {
      const activity = adb("shell","dumpsys","activity","activities");
      return /topResumedActivity=.*[Dd]ocuments[Uu][Ii]|mResumedActivity.*[Dd]ocuments[Uu][Ii]|[Rr]esumed.*[Dd]ocuments[Uu][Ii]/.test(activity);
    }, "second Android documents save dialog",85,200);
    // The provider may be resumed before UIAutomator can serialize its
    // active window. Success means a fresh, actionable native Save node;
    // even a zero-exit dump is not evidence that the XML was created.
    const savePickerFile="/sdcard/aura-saf-window.xml";
    let saveBounds=null, expectedArchiveName=null;
    await waitFor(() => {
      const activity=adb("shell","dumpsys","activity","activities");
      if (!/^\s*(?:topResumedActivity|mResumedActivity)\s*[=:][^\r\n]*\b[\w.]+\.documentsui\//im.test(activity)) {
        return "native DocumentsUI not resumed";
      }
      adb("shell","rm","-f",savePickerFile);
      adb("shell","uiautomator","dump",savePickerFile);
      const hierarchy=adb("shell","cat",savePickerFile);
      const fileNameFields=parsePickerNodes(hierarchy).filter(node=>
        isDocumentsUiNode(node) && node.resource==="android:id/title" &&
        node.className==="android.widget.EditText" &&
        /^aura-fit-complete-\d{4}-\d{2}-\d{2}\.afbackup$/.test(node.text));
      if (fileNameFields.length!==1) return "fresh native Save window has no unique generated backup filename";
      for (const [tag] of hierarchy.matchAll(/<node\b[^>]*>/g)) {
        if (!/\bpackage="[\w.]+\.documentsui"/i.test(tag) ||
            !/\benabled="true"/.test(tag) ||
            !/\b(?:text|content-desc)="(?:save|create|حفظ|إنشاء)"/i.test(tag)) continue;
        const bounds=tag.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
        if (!bounds) continue;
        const [x1,y1,x2,y2]=bounds.slice(1).map(Number);
        if (x2>x1 && y2>y1) {
          saveBounds=[x1,y1,x2,y2];
          expectedArchiveName=fileNameFields[0].text;
          return true;
        }
      }
      return "fresh native window contains no enabled, visible Save control";
    },"fresh actionable Android DocumentsUI Save control for second export",5,300);
    console.log("Verified a fresh native Save control for the second export.");
    adb("shell","input","tap",
      String(Math.floor((saveBounds[0]+saveBounds[2])/2)),
      String(Math.floor((saveBounds[1]+saveBounds[3])/2)));
    await waitFor(async()=>await cdp.js(
      "document.querySelector('[data-testid=full-offline-backup]')?.innerText.includes('اكتمل حفظ الحزمة')"),
      "real Android SAF write + SHA256 readback verified before UI success",100,200);
    console.log("PASS: real Android SAF wrote archive and verified full destination SHA256 readback.");

    // Phase 70: prove the file written by Android SAF can be READ BACK through
    // the *user-facing* Android ACTION_OPEN_DOCUMENT -> WebView file input,
    // SHA256-validated, and explicitly restored into localStorage + IndexedDB.
    // This is distinct from Phase 69's native writer readback smoke test.
    // SAF providers expose content:// document URIs, not necessarily
    // shell-visible /sdcard paths. The real proof is whether native
    // ACTION_OPEN_DOCUMENT returns that saved file to Android WebView and
    // it passes our binary SHA256 and data-restore checks below.

    // Deliberately change user profile and remove the locally saved exercise
    // GIF. Both must return only AFTER the user approves a verified backup.
    const originalName = await cdp.js(
      "JSON.parse(localStorage.getItem('kp.profile') || '{}').name || ''");
    const alteredName = "SAF restore regression changed profile";
    await cdp.js("(() => {const p=JSON.parse(localStorage.getItem('kp.profile')||'{}');"+
      "p.name="+JSON.stringify(alteredName)+";localStorage.setItem('kp.profile',JSON.stringify(p));return true})()");
    await cdp.js("(async()=>{const db=await new Promise((ok,bad)=>{"+
      "const r=indexedDB.open('aura-fit-local-exercise-motion',1);"+
      "r.onsuccess=()=>ok(r.result);r.onerror=()=>bad(r.error)});"+
      "await new Promise((ok,bad)=>{const tx=db.transaction('motions','readwrite');"+
      "tx.objectStore('motions').delete('bench-press');"+
      "tx.oncomplete=ok;tx.onerror=()=>bad(tx.error)});db.close();return true})()");
    await cdp.js("location.hash='#/exercise/bench-press';true");
    await waitFor(async()=>await cdp.js(
      "document.querySelector('[data-exercise-media-mode]')?.getAttribute('data-exercise-media-mode')==='approved-gif'"),
      "exercise reverted to approved preview after deleting imported GIF",70,200);
    await cdp.js("location.hash='#/profile';true");
    await waitFor(async()=>await cdp.js(
      "Boolean(document.querySelector('[data-testid=full-offline-backup]'))"),
      "restore panel ready on Android after deleting local GIF",65,200);

    function parsePickerNodes(xml) {
      const nodes=[], stack=[];
      for (const [tag] of xml.matchAll(/<\/?node\b[^>]*>/g)) {
        if (tag.startsWith("</")) { stack.pop(); continue; }
        const get=(field)=>tag.match(new RegExp('(?:^|\\s)'+field+'="([^"]*)"'))?.[1]||"";
        const bounds=get("bounds").match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.slice(1).map(Number);
        const usable=bounds && bounds[2]>bounds[0] && bounds[3]>bounds[1];
        const node={text:get("text"),description:get("content-desc"),resource:get("resource-id"),className:get("class"),
          packageName:get("package"),visible:get("enabled")==="true"&&!!usable,
          clickable:get("clickable")==="true",bounds,parent:stack.at(-1)};
        nodes.push(node);
        if (!tag.endsWith("/>")) stack.push(node);
      }
      return nodes.filter(node=>node.visible);
    }
    function isDocumentsUiNode(node) {
      return /\b[\w.]+\.documentsui$/i.test(node.packageName);
    }
    function findNativeArchiveTarget(nodes, expectedName) {
      const rows=new Set();
      for (const label of nodes) {
        // Android 15 DocumentsUI gives document titles android:id/title,
        // but the adjacent preview button can also carry the filename.
        if (!isDocumentsUiNode(label) || label.resource!=="android:id/title" || label.text!==expectedName) continue;
        for (let row=label;row && isDocumentsUiNode(row);row=row.parent) {
          if (!/\b[\w.]+\.documentsui:id\/item_root$/i.test(row.resource)) continue;
          if (row.visible && row.clickable) rows.add(row);
          break;
        }
      }
      assert(rows.size<=1,"Native DocumentsUI exposes multiple distinct document rows with the exact saved filename");
      return rows.values().next().value;
    }
    function tapPickerNode(node) {
      const [x1,y1,x2,y2]=node.bounds;
      adb("shell","input","tap",String(Math.floor((x1+x2)/2)),
        String(Math.floor((y1+y2)/2)));
    }

    // Drive the installed Android WebView through its input domain. A DOM
    // click is not a trusted activation; UIAutomator's WebView tree dump can
    // crash Android 15's accessibility service. Hit-test the actual button
    // in WebView CSS coordinates without guessing display or status-bar offsets.
    const scrolled=await cdp.js("(() => {const scope=document.querySelector('[data-testid=full-offline-backup]');"+
      "const b=scope&&[...scope.querySelectorAll('button')].find(x=>x.innerText.includes('فحص حزمة للاستعادة'));"+
      "if(!b)return false;b.scrollIntoView({block:'center',behavior:'instant'});"+
      "window.__auraRestoreTrustedClick=false;window.__auraRestoreFileSelection=null;"+
      "document.addEventListener('change',e=>{const input=e.target;if(!(input instanceof HTMLInputElement)||input.type!=='file'||!scope.contains(input))return;"+
      "const files=Array.from(input.files||[]);window.__auraRestoreFileSelection={count:files.length,backup:files[0]?.name.endsWith('.afbackup')??false,bytes:files[0]?.size??0};},{capture:true});"+
      "b.addEventListener('click',e=>{window.__auraRestoreTrustedClick=e.isTrusted&&navigator.userActivation.isActive},{once:true});"+
      "return true})()");
    assert(scrolled,"Restore button unavailable before Android WebView input");
    let point;
    await waitFor(async()=> {
      point=await cdp.js("(() => {const scope=document.querySelector('[data-testid=full-offline-backup]');"+
        "const b=scope&&[...scope.querySelectorAll('button')].find(x=>x.innerText.includes('فحص حزمة للاستعادة'));"+
        "if(!b||b.disabled)return null;const r=b.getBoundingClientRect();"+
        "const x=r.left+r.width/2,y=r.top+r.height/2;"+
        "return b.contains(document.elementFromPoint(x,y))?{x,y}:null})()");
      return Boolean(point);
    },"restore button is the visible Android WebView hit target",12,150);
    await cdp.call("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});
    await cdp.call("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await waitFor(() => {
      const activity=adb("shell","dumpsys","activity","activities");
      return /topResumedActivity=.*[Dd]ocuments[Uu][Ii]|mResumedActivity.*[Dd]ocuments[Uu][Ii]|[Rr]esumed.*[Dd]ocuments[Uu][Ii]/.test(activity);
    },"native Android ACTION_OPEN_DOCUMENT picker for archive restore",80,200);
    console.log("PASS: native Android DocumentsUI opened after tapping restore in the installed WebView.");
    let openedFile=false, lastPicker="";
    for(let attempt=0;attempt<9;attempt++) {
      adb("shell","uiautomator","dump","/sdcard/aura-restore-picker.xml");
      lastPicker=adb("shell","cat","/sdcard/aura-restore-picker.xml");
      const nodes=parsePickerNodes(lastPicker);
      const found=findNativeArchiveTarget(nodes,expectedArchiveName);
      if(found) {tapPickerNode(found);openedFile=true;break;}
      const downloads=nodes.find(n=>/^Downloads$|^التنزيلات$|^Download$/.test(n.text||n.description));
      const showRoots=nodes.find(n=>/Show roots|Browse|تصفح|إظهار/.test(n.description+" "+n.text));
      if(downloads) tapPickerNode(downloads);
      else if(showRoots) tapPickerNode(showRoots);
      else throw new Error("SAF picker does not display saved .afbackup or Downloads: "+lastPicker.slice(-1800));
      await sleep(500);
    }
    assert(openedFile,"Native Android picker did not expose verified exported backup: "+lastPicker.slice(-1400));

    await waitFor(() => {
      const activity=adb("shell","dumpsys","activity","activities");
      return /^\s*(?:topResumedActivity|mResumedActivity)[=:][^\r\n]*\bcom\.aurafit\.offline\/(?:com\.aurafit\.offline)?\.OfflineActivity\b/m.test(activity);
    },"AuraFit resumed after selecting the native backup document tile",40,200);
    console.log("Native DocumentsUI returned to AuraFit after the document tile tap; checking validated preview.");
    await waitFor(async()=> {
      const status=await cdp.js("(() => {const panel=document.querySelector('[data-testid=full-offline-backup]');"+
        "const preview=document.querySelector('[data-testid=full-backup-preview]');"+
        "return {panel:!!panel,preview:!!preview,ready:preview?.innerText.includes('ملف فيديو/حركة')===true,"+
        "alert:!!panel?.querySelector('[role=alert]'),trusted:window.__auraRestoreTrustedClick===true,"+
        "selection:window.__auraRestoreFileSelection??null}})()");
      return status?.ready ? true : status;
    },"real Android selected .afbackup passed binary SHA256 inspection",120,200);
    assert(await cdp.js("window.__auraRestoreTrustedClick===true"),
      "Restore picker was not launched by trusted Android WebView input");
    const profileNotRestored = await cdp.js(
      "JSON.parse(localStorage.getItem('kp.profile')||'{}').name === "+JSON.stringify(alteredName));
    assert(profileNotRestored,"Choosing a file must not restore user profile before confirmation");
    const gifNotRestored = await cdp.js("(async()=>{const db=await new Promise((ok,bad)=>{"+
      "const r=indexedDB.open('aura-fit-local-exercise-motion',1);"+
      "r.onsuccess=()=>ok(r.result);r.onerror=()=>bad(r.error)});"+
      "const result=await new Promise((ok,bad)=>{const tx=db.transaction('motions','readonly');"+
      "const r=tx.objectStore('motions').get('bench-press');"+
      "r.onsuccess=()=>ok(r.result);r.onerror=()=>bad(r.error)});"+
      "db.close();return !result})()");
    assert(gifNotRestored,"Selecting a backup mutated IndexedDB without user confirmation");
    console.log("PASS: real Android ACTION_OPEN_DOCUMENT delivered verified SAF file to WebView; preview did not alter existing data.");

    const confirmed = await cdp.js("(() => {const scope=document.querySelector('[data-testid=full-offline-backup]');"+
      "const b=[...scope.querySelectorAll('button')].find(x=>x.innerText.includes('تأكيد استعادة الحزمة'));" +
      "if(!b)return false;b.click();return true})()");
    assert(confirmed,"Native restored-archive preview confirmation missing");
    await waitFor(async()=>await cdp.js(
      "document.querySelector('[data-testid=full-offline-backup]')?.innerText.includes('اكتملت الاستعادة')"),
      "explicit Android full restore completed",90,200);
    const nameRestored=await cdp.js(
      "JSON.parse(localStorage.getItem('kp.profile')||'{}').name || ''");
    assert(nameRestored===originalName,
      "Training profile was not restored from the real SAF archive");
    await cdp.js("location.hash='#/exercise/bench-press';true");
    await waitFor(async()=>await cdp.js(
      "(() => {const p=document.querySelector('[data-exercise-media-mode=local-gif]');"+
      "const img=p?.querySelector('img');return !!(img?.complete && img.naturalWidth>0)})()"),
      "imported GIF restored and decoded after SAF archive roundtrip",80,200);
    console.log("PASS: Android SAF complete export -> ACTION_OPEN_DOCUMENT -> SHA256 verify -> explicit restore preserved training and restored playable IndexedDB GIF.");

    // Legacy JSON export is an independent, user-visible backup option.
    // Exercise its real native picker, cancellation and verified write.
    await cdp.js("location.hash='#/profile';true");
    await waitFor(async()=>await cdp.js(
      "Boolean(document.querySelector('[data-testid=json-backup-export]'))"),
      "JSON backup button ready in installed Android WebView");
    async function startJsonExport() {
      const clicked = await cdp.js("(() => {const b=document.querySelector('[data-testid=json-backup-export]');"+
        "window.__auraJsonOutcome=null;"+
        "window.addEventListener('aura-offline-json-save-result',e=>{window.__auraJsonOutcome=e.detail},{once:true});"+
        "if(!b||b.disabled)return false;b.click();return true})()");
      assert(clicked,"JSON backup button failed to open");
      await waitFor(() => /topResumedActivity=.*[Dd]ocuments[Uu][Ii]|mResumedActivity.*[Dd]ocuments[Uu][Ii]|[Rr]esumed.*[Dd]ocuments[Uu][Ii]/.test(
        adb("shell","dumpsys","activity","activities")),
        "legacy JSON Android DocumentsUI save picker",85,200);
      const file="/sdcard/aura-json-save-picker.xml";
      let control=null;
      await waitFor(()=>{
        const activity=adb("shell","dumpsys","activity","activities");
        if (!/topResumedActivity=.*[Dd]ocuments[Uu][Ii]|mResumedActivity.*[Dd]ocuments[Uu][Ii]|[Rr]esumed.*[Dd]ocuments[Uu][Ii]/.test(activity)) return false;
        adb("shell","rm","-f",file);
        adb("shell","uiautomator","dump",file);
        const nodes=parsePickerNodes(adb("shell","cat",file));
        const names=nodes.filter(n=>isDocumentsUiNode(n) && n.resource==="android:id/title"
          && n.className==="android.widget.EditText" && /^aura-fit-backup-\d{4}-\d{2}-\d{2}\.json$/.test(n.text));
        control=nodes.find(n=>isDocumentsUiNode(n) &&
          /^(?:save|create|حفظ|إنشاء)$/i.test(n.text||n.description));
        return names.length===1 && !!control;
      },"fresh native JSON Save control and generated filename",5,300);
      assert(await cdp.js("document.querySelector('[data-testid=json-backup-export]').disabled && window.__auraJsonOutcome===null"),
        "Legacy JSON must not report success while save dialog is open");
      return control.bounds;
    }
    await startJsonExport();
    adb("shell","input","keyevent","4");
    await waitFor(async()=>{
      const result=await cdp.js("window.__auraJsonOutcome");
      return result?.status==="cancelled" && result.bytes===0;
    },"legacy JSON save cancelled without verified backup",60,200);
    await waitFor(async()=>await cdp.js(
      "!document.querySelector('[data-testid=json-backup-export]').disabled && document.body.innerText.includes('أُلغي حفظ ملف JSON')"),
      "legacy JSON cancellation visibly reported",60,200);
    const jsonBounds=await startJsonExport();
    adb("shell","input","tap",String(Math.floor((jsonBounds[0]+jsonBounds[2])/2)),
      String(Math.floor((jsonBounds[1]+jsonBounds[3])/2)));
    await waitFor(async()=>{
      const outcome=await cdp.js("window.__auraJsonOutcome");
      return outcome?.status==="saved" && outcome.bytes>0;
    },"legacy JSON save verified actual destination digest and byte length",100,200);
    await waitFor(async()=>await cdp.js("document.body.innerText.includes('تم حفظ ملف JSON والتحقق من سلامته')"),
      "legacy JSON native verified save visibly reported",60,200);
    console.log("PASS: independent legacy JSON SAF cancellation and verified destination readback.");

    console.log("ANDROID OFFLINE EMULATOR PASS: first-run offline WebView, decoded GIF/SVG, "+
      "local navigation, Android persistence after restart, local exercise Blob playback.");
  } finally {
    cdp?.close();
    try { adb("forward","--remove","tcp:"+PORT); } catch {}
  }
}
run().catch((error) => {
  console.error("ANDROID EMULATOR FAILED: "+String(error));
  const folder = "android-emulator-diagnostics";
  mkdirSync(folder, { recursive:true });
  writeFileSync(folder+"/failure.txt", String(error)+"\n");
  const logcat = inspectLog();
  writeFileSync(folder+"/logcat.txt", logcat);
  console.error(logcat);
  const screen = spawnSync("adb", ["exec-out","screencap","-p"],
    {timeout:15_000,maxBuffer:5*1024*1024});
  if (screen.status===0 && screen.stdout?.length) {
    writeFileSync(folder+"/screen.png", screen.stdout);
  }
  process.exitCode=1;
});
