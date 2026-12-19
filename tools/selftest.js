// Runs the engine on a synthetic image in Node: node tools/selftest.js
// Checks that the result is finite, closer to the truth than the input, and that the
// settings (plain binning, linear blur amount, structure mask) behave as documented.
var path = require("path");
var DBD = require(path.join(__dirname, "..", "src", "scripts", "DirectionalBinDenoise", "DirectionalBinDenoise-engine.jsh"));

var w = 384, h = 320, N = w * h, truth = new Float32Array(N), noisy = new Float32Array(N), seed = 42;
function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
function gaussRnd() { return Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd()); }
for (var y = 0; y < h; ++y)
   for (var x = 0; x < w; ++x) {
      // sky + three curved filaments in the left half; the right half is empty sky
      var v = 0.10, d;
      if (x < 230) {
         d = y - (60 + 0.25 * x + 20 * Math.sin(x / 40));  v += 0.06 * Math.exp(-0.5 * d * d / 6);
         d = y - (150 + 0.10 * x);                          v += 0.04 * Math.exp(-0.5 * d * d / 4);
         d = y - (250 - 0.30 * x + 15 * Math.cos(x / 30));  v += 0.03 * Math.exp(-0.5 * d * d / 9);
      }
      truth[y * w + x] = v;
      noisy[y * w + x] = v + 0.03 * gaussRnd();
   }

function rmse(a) { var s = 0; for (var i = 0; i < N; ++i) { var e = a[i] - truth[i]; s += e * e; } return Math.sqrt(s / N); }
function run(opts) { return DBD.denoise(new Float32Array(noisy), w, h, opts); }
var fail = 0;
function check(name, ok, info) { console.log((ok ? "ok    " : "FAIL  ") + name + (info ? "  (" + info + ")" : "")); if (!ok) fail = 1; }

var eIn = rmse(noisy);
var def = run({ returnMask: true }), eDef = rmse(def.data);
var plain = run({ linearBlur: 0 }), ePlain = rmse(plain.data);
var zero = run({ dirAmount: 0 });
var half = run({ amount: 0.5 });

var finite = true, i;
for (i = 0; i < N; ++i) if (!(def.data[i] === def.data[i]) || Math.abs(def.data[i]) > 10) finite = false;
check("result is finite", finite);
check("default result is at least 3x closer to the truth than the input", eDef < eIn / 3, eIn.toFixed(4) + " -> " + eDef.toFixed(4));
check("plain binning also denoises", ePlain < eIn / 3, ePlain.toFixed(4));
check("noise sigma is measured", Math.abs(def.noiseSigma - 0.03) < 0.006, def.noiseSigma.toFixed(4));
var same = true;
for (i = 0; i < N; ++i) if (Math.abs(zero.data[i] - plain.data[i]) > 1e-6) same = false;
check("linear blur amount 0 equals plain binning", same);
var mid = true;
for (i = 0; i < N; ++i) if (Math.abs(half.data[i] - 0.5 * (noisy[i] + def.data[i])) > 1e-5) mid = false;
check("overall amount 0.5 is halfway between input and result", mid);
var mL = 0, mR = 0, nL = 0, nR = 0;
for (y = 20; y < h - 20; ++y)
   for (x = 20; x < w - 20; ++x) {
      if (x < 200) { mL += def.mask[y * w + x]; ++nL; } else if (x > 270) { mR += def.mask[y * w + x]; ++nR; }
   }
check("structure mask is higher on the filaments than on empty sky", mL / nL > 3 * (mR / nR) && mL / nL > 0.1,
      (mL / nL).toFixed(3) + " vs " + (mR / nR).toFixed(3));
process.exit(fail);
