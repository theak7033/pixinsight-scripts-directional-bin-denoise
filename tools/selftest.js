// Node self-test of the portable math in DirectionalBinDenoise.js, on synthetic images only.
// It does NOT test the dialog, the preview panel or image I/O: those run only inside PixInsight.
//   node tools/selftest.js
var fs = require("fs"), path = require("path");
var file = path.join(__dirname, "..", "src", "scripts", "DirectionalBinDenoise", "DirectionalBinDenoise.js");
var src = fs.readFileSync(file, "utf8");
var failed = 0;
function check(name, ok, info) { console.log((ok ? "ok    " : "FAIL  ") + name + (info ? "  [" + info + "]" : "")); if (!ok) ++failed; }

check("first line is '#engine v8'", src.split("\n")[0] === "#engine v8");
check("no CR line ends", src.indexOf("\r") < 0);
check("#feature-info is one line", !/#feature-info[^\n]*\\\n/.test(src));
check("no project #include", !/#include\s+"/.test(src));
var a = src.indexOf("// BEGIN portable denoise math"), b = src.indexOf("// END portable denoise math");
check("portable block markers", a > 0 && b > a);
var DBD = new Function(src.slice(a, b) + "\nreturn DBD;")();

// ---- synthetic scene: curved filaments on a sky gradient, correlated noise
var W = 768, H = 640, N = W * H, truth = new Float32Array(N), x, y, i;
for (y = 0; y < H; ++y)
   for (x = 0; x < W; ++x) {
      var v = 0.05 + 0.00002 * x;
      if (x < 520) {
         var d1 = y - (200 + 60 * Math.sin(x / 120)), d2 = y - (330 + 40 * Math.sin(x / 90 + 1));
         var fade = Math.min(1, (520 - x) / 100);
         v += fade * (0.05 * Math.exp(-d1 * d1 / 50) + 0.03 * Math.exp(-d2 * d2 / 128));
      }
      truth[y * W + x] = v;
   }
var SIGMA = 0.03, noise = DBD.noiseTile(1024, 0.15, 0.15), noisy = new Float32Array(N);
for (y = 0; y < H; ++y) for (x = 0; x < W; ++x) noisy[y * W + x] = truth[y * W + x] + SIGMA * noise[y * 1024 + x];
function rmse(p, q, n) { var s = 0; for (var k = 0; k < n; ++k) { var d = p[k] - q[k]; s += d * d; } return Math.sqrt(s / n); }
function crop(src, w, x0, y0, cw, ch) { var o = new Float32Array(cw * ch); for (var yy = 0; yy < ch; ++yy) for (var xx = 0; xx < cw; ++xx) o[yy * cw + xx] = src[(y0 + yy) * w + x0 + xx]; return o; }

var models = DBD.analyze(noisy, W, H);
check("noise sigma measured", Math.abs(models.noise.median / SIGMA - 1) < 0.15, models.noise.median.toFixed(4) + " vs " + SIGMA);

var r = DBD.denoise(noisy, W, H, { returnMask: true });
var e0 = rmse(noisy, truth, N), e1 = rmse(r.data, truth, N), fin = true;
for (i = 0; i < N; ++i) if (!isFinite(r.data[i])) fin = false;
check("output finite", fin);
check("error drops at least 4x", e1 < e0 / 4, e0.toFixed(4) + " -> " + e1.toFixed(4));
var plain = DBD.denoise(noisy, W, H, { linearBlur: 0, returnMask: true });
check("linear blur off: no mask, still denoises", plain.mask === null && rmse(plain.data, truth, N) < e0 / 3, rmse(plain.data, truth, N).toFixed(4));
check("linear blur helps on filaments", e1 < rmse(plain.data, truth, N));
var mf = 0, nf = 0, ms = 0, nsk = 0;
for (y = 40; y < H - 40; ++y) for (x = 40; x < W - 40; ++x) {
   if (x < 400 && Math.abs(y - (200 + 60 * Math.sin(x / 120))) < 3) { mf += r.mask[y * W + x]; ++nf; }
   if (x > 600) { ms += r.mask[y * W + x]; ++nsk; }
}
check("structure mask: on filaments, off sky", mf / nf > 0.4 && ms / nsk < 0.05, (mf / nf).toFixed(3) + " / " + (ms / nsk).toFixed(3));
var half = DBD.denoise(noisy, W, H, { amount: 0.5 }), okHalf = true;
for (i = 0; i < N; i += 97) if (Math.abs(half.data[i] - 0.5 * (noisy[i] + r.data[i])) > 1e-5) okHalf = false;
check("amount 0.5 is the half blend", okHalf);
var longer = DBD.denoise(noisy, W, H, { linearBlur: 7.5, dirScale: 30 });
check("length is a continuous setting (7.5 runs, differs from 3)", rmse(longer.data, r.data, N) > 1e-5 && rmse(longer.data, truth, N) < e0 / 3);

// ---- a region processed alone (with margin, shared models) must equal the same region of the full run
var o = { models: models }, m = DBD.margin(o), rx = 208, ry = 144, rw = 256, rh = 192;
var ex0 = Math.floor(Math.max(0, rx - m) / 16) * 16, ey0 = Math.floor(Math.max(0, ry - m) / 16) * 16;
var ex1 = Math.min(W, rx + rw + m), ey1 = Math.min(H, ry + rh + m), ew = ex1 - ex0, eh = ey1 - ey0;
var full = DBD.denoise(noisy, W, H, { models: models });
var part = DBD.denoise(crop(noisy, W, ex0, ey0, ew, eh), ew, eh, { models: models, x0: ex0, y0: ey0 });
var dreg = rmse(crop(part.data, ew, rx - ex0, ry - ey0, rw, rh), crop(full.data, W, rx, ry, rw, rh), rw * rh);
check("preview region matches the full run", dreg < 0.1 * SIGMA, "rms diff " + (dreg / SIGMA).toFixed(4) + " sigma, margin " + m + " px");

// ---- suggested settings, display helpers
var sg = DBD.suggest(noisy, W, H, models);
check("suggested settings in range", sg.snr >= 2 && sg.snr <= 50 && sg.levels >= 2 && sg.levels <= 7 && sg.linearBlur >= 0.5 && sg.linearBlur <= 12 && sg.amount > 0 && sg.amount <= 1 && sg.linearOn === true, JSON.stringify(sg));
var st = DBD.stretchParams([noisy]);
check("stretch: monotonic, 0..1, median to 0.25", DBD.stretch(0, st) === 0 && DBD.stretch(1, st) === 1 && DBD.stretch(0.3, st) > DBD.stretch(0.1, st) && Math.abs(DBD.stretch(0.06, st) - 0.25) < 0.1, JSON.stringify(st));
var rs = DBD.resample(truth, W, H, 96, 80), up = DBD.resample(truth, W, H, W * 2, H * 2);
check("resample down and up", rs.length === 96 * 80 && Math.abs(rs[40 * 96 + 90] - truth[324 * W + 724]) < 0.002 && up[0] === truth[0] && up.length === 4 * N);

console.log(failed ? failed + " check(s) FAILED" : "all checks passed");
process.exit(failed ? 1 : 0);
