// Runs the PixInsight side of DirectionalBinDenoise.js in Node against minimal fakes of the
// PixInsight API: dialog flow (whole image, mouse rectangle, double click, automatic update),
// full-image run and usage statistics. It catches slips in the script's own code; it cannot
// tell whether the real API behaves like the fakes. The statistics address is replaced by a
// test one and the network is a fake, so this never posts to the real form.
//   node tools/smoketest.js
var fs = require("fs"), vm = require("vm"), path = require("path");
var src = fs.readFileSync(path.join(__dirname, "..", "src", "scripts", "DirectionalBinDenoise", "DirectionalBinDenoise.js"), "utf8");
var realUrl = (/^   url:   "([^"]*)",/m.exec(src) || [])[1];
var KEYS = ["event", "script", "pi", "os", "install", "color", "megapixels", "peak_snr", "coverage_pct", "protection", "levels", "linear_blur", "length", "dir_smoothing", "blur_amount", "mask_threshold", "amount", "quality", "auto_kept", "previews", "in_place", "mask_output", "seconds", "error"];
// the script as PixInsight's preprocessor would leave it, with the statistics pointed at a test form
function prepared(configured) {
   var s = src.replace(/^#define TITLE.*$/m, 'var TITLE = "DirectionalBinDenoise";').replace(/^#define VERSION\s+(.*)$/m, "var VERSION = $1;").replace(/^#.*$/gm, "");
   s = s.replace(/^(   url:   )"[^"]*",/m, configured ? '$1"https://forms.example/formResponse",' : '$1"",');
   if (configured) KEYS.forEach(function (k, n) { s = s.replace(new RegExp("^(      " + k + ": +)\"[^\"]*\"", "m"), '$1"entry.' + (1000 + n) + '"'); });
   return s;
}
var W = 900, H = 700, data = new Float32Array(W * H), seed = 7;
for (var i = 0; i < W * H; ++i) { seed = (seed * 16807) % 2147483647; var x = i % W, y = (i / W) | 0; data[i] = 0.05 + 0.03 * Math.exp(-Math.pow(y - 300 - 40 * Math.sin(x / 80), 2) / 60) + 0.02 * (seed / 2147483647 - 0.5); }
function anyProxy(name) { return new Proxy(function () {}, { get: function (t, k) { if (k === Symbol.toPrimitive) return function () { return 0; }; if (k === "width") return function () { return 100; }; return t[k] !== undefined ? t[k] : (t[k] = anyProxy(name + "." + String(k))); }, set: function (t, k, v) { t[k] = v; return true; }, apply: function () { return anyProxy(name + "()"); }, construct: function () { return anyProxy("new " + name); } }); }
var written = [];
var image = { width: W, height: H, isColor: false, sample: function (x, y) { return data[y * W + x]; },
   getSamples: function (a, r) { for (var k = 0; k < W * H; ++k) a[k] = data[k]; }, setSamples: function (a) { written.push(a.length); } };
var win = { isNull: false, keywords: [], copyAstrometricSolution: function () {}, show: function () {} };
var mainView = { id: "img", isNull: false, isPreview: false, image: image, window: win, beginProcess: function () {}, endProcess: function () {} };
var preview = { id: "Preview01", isNull: false, isPreview: true, image: image, window: win };
win.mainView = mainView; win.currentView = preview; win.previewRect = function () { return { x0: 300, y0: 200, x1: 620, y1: 440 }; };
var bitmaps = [];
function Bitmap(w, h) { this.width = w; this.height = h; this.px = new Uint32Array(w * h); bitmaps.push(this); }
Bitmap.prototype.setPixel = function (x, y, v) { if (x < 0 || y < 0 || x >= this.width || y >= this.height) throw new Error("setPixel out of range"); this.px[y * this.width + x] = v; };
function Widget() { var self = this; return new Proxy(this, { get: function (t, k) { if (k in t) return t[k]; if (k === "font") return { width: function () { return 150; } }; return t[k] = anyProxy(String(k)); } }); }
function ImageWindow(w, h, nc) { var im = { width: w, height: h, sample: function () { return 0; }, setSamples: function (a) { written.push(a.length); } }; this.mainView = { image: im, beginProcess: function () {}, endProcess: function () {} }; this.keywords = []; this.copyAstrometricSolution = function () {}; this.show = function () {}; }
ImageWindow.windowById = function () { return { isNull: true }; }; ImageWindow.activeWindow = { isNull: true };
var ctx = { console: { writeln: function () {}, show: function () {}, criticalln: function (s) { console.log("CRITICAL", s); }, warningln: function () {} }, Math: Math, Float32Array: Float32Array, Int32Array: Int32Array, Uint32Array: Uint32Array, Array: Array, Date: Date, Error: Error, String: String, isFinite: isFinite, encodeURIComponent: encodeURIComponent, DataType_Boolean: 1, DataType_String: 2,
   CoreApplication: { ensureMinimumVersion: function () {}, versionMajor: 1, versionMinor: 9, versionRelease: 6, versionRevision: 0, platform: "TestOS" }, processEvents: function () {}, Rect: function (a, b, c, d) { this.x0 = a; this.y0 = b; this.x1 = c; this.y1 = d; }, Bitmap: Bitmap, ImageWindow: ImageWindow,
   Dialog: Widget, MessageBox: function () { this.execute = function () {}; }, UndoFlag_NoSwapFile: 0, TextAlign_Right: 0, TextAlign_VertCenter: 0, MouseButton_Left: 1, MouseButton_Right: 2, StdIcon_Warning: 0, StdIcon_Error: 0, StdButton_Ok: 0 };
["Label", "ViewList", "NumericControl", "ComboBox", "CheckBox", "GroupBox", "PushButton", "Control", "HorizontalSizer", "VerticalSizer", "Graphics", "Brush", "Pen"].forEach(function (n) { ctx[n] = anyProxy(n); });
var timers = [];
ctx.Timer = function () { var self = this; this.started = false; this.start = function () { self.started = true; }; this.stop = function () { self.started = false; }; timers.push(this); };
var posts = [], net = { fail: false, code: 200, throws: false }, store = {};
ctx.NetworkTransfer = function () { var self = this; this.responseCode = 0; this.setURL = function (u) { self.url = u; }; this.setConnectionTimeout = function () {}; this.setCustomHTTPHeaders = function (h) { self.headers = h; };
   this.post = function (b) { if (net.throws) throw new Error("no network"); if (net.fail) return false; posts.push({ url: self.url, body: b, headers: self.headers }); self.responseCode = net.code; return true; }; };
ctx.Settings = { lastReadOK: false, read: function (k) { ctx.Settings.lastReadOK = k in store; return store[k]; }, write: function (k, t, v) { store[k] = v; } };
var EXPORT = "\nthis.T = { computePreview: computePreview, originalRegion: originalRegion, previewBitmap: previewBitmap, processView: processView, panelToRegion: panelToRegion, params: params, DenoiseDialog: DenoiseDialog, scaleForDisplay: scaleForDisplay, reportUsage: reportUsage, telemetryRecord: telemetryRecord, telemetryConfigured: telemetryConfigured, scrubText: scrubText, TELEMETRY: TELEMETRY, runState: runState, usage: usage, main: main };";
vm.createContext(ctx);
vm.runInContext(prepared(true) + EXPORT, ctx);
var T = ctx.T, ok = true;
function check(n, c, info) { console.log((c ? "ok    " : "FAIL  ") + n + (info ? "  [" + info + "]" : "")); if (!c) ok = false; }
// --- dialog opened on the image: whole image, original, nothing denoised
T.params.view = mainView;
var dlg = new T.DenoiseDialog();
check("opens on the whole image, original, not denoised", dlg.pv && dlg.pv.w === W && dlg.pv.h === H && dlg.pv.after === null && !dlg.zoomed && T.params.previewMode === 0 && dlg.bitmap && dlg.bitmap.width === 560, dlg.bitmap.width + "x" + dlg.bitmap.height + " | " + dlg.status.text);
var bh = dlg.bitmap.height, oy = (560 - bh) >> 1;
// --- a click does nothing
dlg.previewControl.onMousePress(100, 100, 1, 1, 0); dlg.previewControl.onMouseRelease(101, 101, 1, 0, 0);
check("a click keeps the whole image", !dlg.zoomed && dlg.drag === null);
// --- drag a rectangle (bottom-right to top-left, to test the ordering)
dlg.previewControl.onMousePress(420, oy + 300, 1, 1, 0); dlg.previewControl.onMouseMove(300, oy + 200, 1, 0);
check("rectangle follows the mouse", dlg.drag && dlg.drag.x1 === 300);
dlg.previewControl.onPaint();
dlg.previewControl.onMouseRelease(140, oy + 100, 1, 0, 0);
var s = W / 560, r = dlg.pv.rect;
check("dragged rectangle becomes the region, shown as original", dlg.zoomed && dlg.pv.after === null && T.params.previewMode === 0 && Math.abs(r.x0 - 140 * s) <= 1 && Math.abs(r.x1 - 420 * s) <= 1 && Math.abs(r.y0 - 100 * s) <= 1 && Math.abs(r.y1 - 300 * s) <= 1, JSON.stringify(r) + " | " + dlg.status.text);
var orig = T.originalRegion(mainView, r), same = true; for (var k = 0; k < orig.before[0].length; k += 37) if (orig.before[0][k] !== data[(r.y0 + ((k / orig.w) | 0)) * W + r.x0 + k % orig.w]) same = false;
check("region pixels are the image's pixels", same);
// --- asking for the denoised layer before denoising falls back to the original
T.params.previewMode = 1; dlg.showPreview();
check("'Denoised' before denoising falls back to original", T.params.previewMode === 0 && dlg.status.text.indexOf("Not denoised yet") === 0, dlg.status.text);
// --- a setting change schedules the update; the timer fires it
T.params.snr = 10; dlg.settingChanged();
check("setting change starts the timer", dlg.timer && dlg.timer.started === true);
dlg.timer.onTimeout();
check("automatic update denoises the region and shows it", dlg.pv.after && dlg.pv.after[0].length === dlg.pv.w * dlg.pv.h && T.params.previewMode === 1 && dlg.pv.rect === r, dlg.status.text);
for (var mode = 0; mode < 3; ++mode) check("bitmap mode " + mode, T.previewBitmap(dlg.pv, mode, true) !== null);
// --- hold the right button: original while held, back to the denoised result on release
var den = dlg.bitmap; dlg.previewControl.onMousePress(50, 50, 2, 2, 0);
var held = dlg.bitmap, differ = false; for (var q = 0; q < den.px.length; q += 11) if (den.px[q] !== held.px[q]) differ = true;
check("right button held shows the original", dlg.peek === true && held !== den && differ && T.params.previewMode === 1 && dlg.drag === null);
dlg.previewControl.onMouseMove(80, 80, 2, 0); dlg.previewControl.onMouseRelease(80, 80, 2, 0, 0);
check("released: back to the denoised result, region unchanged", dlg.peek === false && dlg.bitmap === den && dlg.pv.rect === r && T.params.previewMode === 1);
// --- zoom further inside the region
var bw2 = dlg.bitmap.width, bh2 = dlg.bitmap.height, ox2 = (560 - bw2) >> 1, oy2 = (560 - bh2) >> 1;
dlg.previewControl.onMousePress(ox2 + 10, oy2 + 10, 1, 1, 0); dlg.previewControl.onMouseRelease(ox2 + 20, oy2 + 20, 1, 0, 0);
var r2 = dlg.pv.rect;
check("drag inside a region zooms further; tiny selection grows to 64 px", r2.x1 - r2.x0 === 64 && r2.y1 - r2.y0 === 64 && r2.x0 >= r.x0 && r2.x1 <= r.x1 && dlg.pv.after === null, JSON.stringify(r2));
// --- change during a computation is not lost
dlg.busy = true; dlg.settingChanged(); check("change while busy is remembered", dlg.stale === true && dlg.timer.started === false); dlg.busy = false; dlg.stale = false;
// --- whole image: no automatic denoise
dlg.showWhole(); dlg.settingChanged();
check("whole image is not denoised automatically", !dlg.zoomed && dlg.timer.started === false && dlg.pv.after === null);
T.params.autoUpdate = false; dlg.previewControl.onMousePress(100, oy + 100, 1, 1, 0); dlg.previewControl.onMouseRelease(300, oy + 250, 1, 0, 0); dlg.settingChanged();
check("automatic update can be switched off", dlg.zoomed && dlg.timer.started === false);
dlg.updatePreview(); check("Denoise region button still works", !!dlg.pv.after);
T.params.linearOn = false; dlg.updatePreview(); T.params.previewMode = 2; dlg.showPreview();
check("linear blur off: mask view falls back", dlg.pv.mask === null && T.params.previewMode === 0, dlg.status.text); T.params.linearOn = true;
// --- opened on a PixInsight preview: zoomed to its rectangle
T.params.view = preview; var d2 = new T.DenoiseDialog();
check("PixInsight preview selected: starts zoomed on it", d2.zoomed && d2.pv.w === 320 && d2.pv.h === 240 && d2.pv.rect.x0 === 300 && d2.pv.after === null);
// --- double click: back to the whole image (the press/release pairs of a double click must not select anything)
dlg.previewControl.onMousePress(200, 200, 1, 1, 0); dlg.previewControl.onMouseRelease(200, 200, 1, 0, 0);
dlg.previewControl.onMouseDoubleClick(200, 200, 1, 0); dlg.previewControl.onMouseRelease(200, 200, 1, 0, 0);
check("double click returns to the whole image", !dlg.zoomed && dlg.pv.w === W && dlg.pv.h === H && dlg.pv.after === null && dlg.drag === null, dlg.status.text);
dlg.previewControl.onMouseDoubleClick(200, 200, 1, 0); check("double click on the whole image changes nothing", !dlg.zoomed && dlg.pv.w === W);
dlg.previewControl.onMousePress(100, oy + 100, 1, 1, 0); dlg.previewControl.onMouseRelease(300, oy + 250, 1, 0, 0);
// --- edges
var e = T.panelToRegion({ x0: -50, y0: -50, x1: 900, y1: 900 }, dlg.pv, dlg.bitmap.width, dlg.bitmap.height);
check("drag beyond the picture clamps to it", e.x0 === dlg.pv.rect.x0 && e.x1 === dlg.pv.rect.x1 && e.y0 === dlg.pv.rect.y0 && e.y1 === dlg.pv.rect.y1);
T.params.outputMask = true; written.length = 0; T.processView(preview);
check("OK processes the whole image + mask", written.length >= 2 && written.every(function (n) { return n === W * H; }));

// ------------------------------------------------------------------ usage statistics
console.log("== usage statistics ==");
check("real statistics address is never used by the tests", posts.every(function (p) { return p.url === "https://forms.example/formResponse"; }), "script ships with " + (realUrl ? "a form address" : "no address (inactive)"));
check("one form field per column, in order", JSON.stringify(Object.keys(T.TELEMETRY.fields)) === JSON.stringify(KEYS));
check("configured: checkbox shown, ticked by default", dlg.telemetryBox.visible === true && dlg.telemetryBox.checked === true);
function decode(b) { var o = {}; b.split("&").forEach(function (kv) { var q = kv.split("="); o[KEYS[+q[0].replace("entry.", "") - 1000]] = decodeURIComponent(q[1]); }); return o; }
posts.length = 0;
check("run record accepted", T.reportUsage({ event: "run", seconds: 12.34 }) === true && posts.length === 1 && posts[0].headers[0] === "Content-Type: application/x-www-form-urlencoded");
var rec = decode(posts[0].body);
check("record has the run's values", rec.event === "run" && rec.pi === "1.9.6-0" && rec.os === "TestOS" && /^[0-9a-f]{16}$/.test(rec.install) && rec.color === "mono" && rec.megapixels === "0.6" && rec.seconds === "12.3" && rec.linear_blur === "yes" && rec.quality === "Normal" && rec.mask_output === "yes" && rec.in_place === "no" && +rec.previews >= 3 && rec.error === undefined, JSON.stringify(rec));
check("nothing identifying in the record", posts[0].body.indexOf("img") < 0 && posts[0].body.indexOf("Preview01") < 0);
var id1 = rec.install; posts.length = 0; T.reportUsage({ event: "run", seconds: 1 });
check("installation id is stable", decode(posts[0].body).install === id1 && store["DirectionalBinDenoise/installId"] === id1);
T.params.linearOn = false; posts.length = 0; T.reportUsage({ event: "run", seconds: 1 }); rec = decode(posts[0].body);
check("linear blur off: its settings are left out", rec.linear_blur === "no" && rec.length === undefined && rec.mask_threshold === undefined); T.params.linearOn = true;
posts.length = 0; T.reportUsage({ event: "error", error: "Cannot open 'C:\\Users\\Someone\\My Pictures\\m31.xisf' at /home/someone/x.fit" }); rec = decode(posts[0].body);
check("error record: paths removed", rec.event === "error" && rec.error.indexOf("Someone") < 0 && rec.error.indexOf("someone") < 0 && rec.error.indexOf("<path>") >= 0, rec.error);
check("long error text is cut", T.scrubText(new Array(500).join("x")).length === 300);
posts.length = 0; net.fail = true; check("no network: quietly false", T.reportUsage({ event: "run", seconds: 1 }) === false); net.fail = false;
net.throws = true; check("network exception: quietly false", T.reportUsage({ event: "run", seconds: 1 }) === false); net.throws = false;
net.code = 403; check("server refusal: false", T.reportUsage({ event: "run", seconds: 1 }) === false); net.code = 200;
store["DirectionalBinDenoise/telemetry"] = false; posts.length = 0;
check("switched off: nothing posted", T.reportUsage({ event: "run", seconds: 1 }) === false && posts.length === 0);
var d3 = new T.DenoiseDialog(); check("switched-off choice is remembered by the dialog", d3.telemetryBox.checked === false);
d3.telemetryBox.checked = true; d3.okButton.onClick(); check("ticking it again is saved on OK", store["DirectionalBinDenoise/telemetry"] === true);
// auto settings kept
var d4 = new T.DenoiseDialog(); posts.length = 0; T.reportUsage({ event: "run", seconds: 1 });
check("untouched automatic settings are reported as kept", decode(posts[0].body).auto_kept === "yes" && decode(posts[0].body).peak_snr !== undefined);
T.params.snr = 9; posts.length = 0; T.reportUsage({ event: "run", seconds: 1 });
check("changed settings are reported as not kept", decode(posts[0].body).auto_kept === "no" && decode(posts[0].body).protection === "9");
// main(): cancelled dialog posts nothing; no image posts nothing
posts.length = 0; ctx.ImageWindow.activeWindow = win; ctx.Dialog.prototype.execute = function () { return false; }; T.main();
check("cancelled: nothing posted", posts.length === 0);
ctx.Dialog.prototype.execute = function () { return true; }; written.length = 0; T.main();
check("OK: image processed and one run record posted", posts.length === 1 && decode(posts[0].body).event === "run" && written.length >= 1, posts.length + " post(s)");
// not configured: checkbox hidden, nothing sent
var ctxB = ctx; posts.length = 0; store = {};
vm.runInContext(prepared(false).replace(/\bvar DenoiseDialog = class/, "DenoiseDialog = class") + "\nthis.U = { configured: telemetryConfigured(), sent: reportUsage({ event: 'run', seconds: 1 }), box: (function(){ params.view = null; return new DenoiseDialog().telemetryBox.visible; })() };", ctxB);
check("not configured: inactive, checkbox hidden, nothing sent", ctx.U.configured === false && ctx.U.sent === false && ctx.U.box === false && posts.length === 0);
console.log(ok ? "all checks passed" : "some checks FAILED");
process.exit(ok ? 0 : 1);
