#engine v8
#feature-id    DirectionalBinDenoise : Utilities > DirectionalBinDenoise
#feature-info  Denoises very noisy starless images by recursive adaptive binning, with a linear blur along the local filament direction at every bin level. Has a preview on a selected region.

#include <pjsr/ButtonCodes.jsh>
#include <pjsr/DataType.jsh>
#include <pjsr/StdButton.jsh>
#include <pjsr/StdIcon.jsh>
#include <pjsr/TextAlign.jsh>
#include <pjsr/UndoFlag.jsh>

CoreApplication.ensureMinimumVersion( 1, 9, 4 );

#define TITLE   "DirectionalBinDenoise"
#define VERSION "0.4.0"

// BEGIN portable denoise math
// Pure math on Float32Array channels, no PixInsight API: tools/selftest.js runs this block in Node.
//
// Recursive adaptive binning with a linear blur at every level:
//   level 0 = the image; level L = the image averaged over a window of bin size b = 2^L.
//   Working from the finest level up, every pixel takes the finest level whose S/N above
//   the sky reaches the target ("protection"); what is still too noisy is passed on to the
//   next, coarser level. Levels are blended with soft, smoothed masks (no patches).
//   Inside the structure mask the window of each level is stretched along the local structure
//   direction: length = linearBlur * b, width ~ 0.35 * b. Elsewhere the windows are square.

var DBD = {};
var MASK_DEFAULT = 8;

// Calibrations on simulated noise depend only on the settings, so they are kept between runs
// (this is most of the fixed cost of a small preview).
DBD.memoStore = {};
DBD.memo = function (key, fn) {
   if (!(key in DBD.memoStore)) DBD.memoStore[key] = fn();
   return DBD.memoStore[key];
};

// ---------------------------------------------------------------- small utilities
DBD.select = function (a, n, k) {
   var lo = 0, hi = n - 1;
   while (hi > lo) {
      var pivot = a[(lo + hi) >> 1], i = lo, j = hi;
      while (i <= j) {
         while (a[i] < pivot) ++i;
         while (a[j] > pivot) --j;
         if (i <= j) { var t = a[i]; a[i] = a[j]; a[j] = t; ++i; --j; }
      }
      if (k <= j) hi = j; else if (k >= i) lo = i; else break;
   }
   return a[k];
};

DBD.medianInPlace = function (a, n) {
   if (n < 1) return 0;
   return DBD.select(a, n, n >> 1);
};

DBD.std = function (a) {
   var n = a.length, s = 0, s2 = 0;
   for (var i = 0; i < n; ++i) { s += a[i]; s2 += a[i] * a[i]; }
   var m = s / n;
   return Math.sqrt(Math.max(0, s2 / n - m * m));
};

// ---------------------------------------------------------------- blurs (clamped edges)
// One box pass of radius r (window 2r+1), in place, using tmp of the same size.
DBD.box = function (a, w, h, r, tmp) {
   if (r < 1) return;
   var x, y, o, s, n = 2 * r + 1, inv = 1 / n;
   var rx = Math.min(r, w - 1), ry = Math.min(r, h - 1);
   for (y = 0; y < h; ++y) {
      o = y * w;
      s = a[o] * (r + 1);
      for (x = 1; x <= r; ++x) s += a[o + (x < w ? x : w - 1)];
      for (x = 0; x < w; ++x) {
         tmp[o + x] = s * inv;
         var xa = x + r + 1, xs = x - r;
         s += a[o + (xa < w ? xa : w - 1)] - a[o + (xs > 0 ? xs : 0)];
      }
   }
   var col = new Float64Array(w);
   for (x = 0; x < w; ++x) col[x] = tmp[x] * (r + 1);
   for (y = 1; y <= r; ++y) {
      o = (y < h ? y : h - 1) * w;
      for (x = 0; x < w; ++x) col[x] += tmp[o + x];
   }
   for (y = 0; y < h; ++y) {
      o = y * w;
      for (x = 0; x < w; ++x) a[o + x] = col[x] * inv;
      var ya = y + r + 1, ys = y - r;
      var oa = (ya < h ? ya : h - 1) * w, os = (ys > 0 ? ys : 0) * w;
      for (x = 0; x < w; ++x) col[x] += tmp[oa + x] - tmp[os + x];
   }
};

// Gaussian blur in place. Exact separable kernel for small sigma, three box passes otherwise.
DBD.gauss = function (a, w, h, sigma, tmp) {
   if (!(sigma > 0.05)) return;
   var x, y, k, o, s;
   if (sigma < 2.5) {
      var R = Math.max(1, Math.ceil(3 * sigma)), ker = new Float64Array(2 * R + 1), sum = 0;
      for (k = -R; k <= R; ++k) { ker[k + R] = Math.exp(-0.5 * k * k / (sigma * sigma)); sum += ker[k + R]; }
      for (k = 0; k <= 2 * R; ++k) ker[k] /= sum;
      for (y = 0; y < h; ++y) {
         o = y * w;
         for (x = 0; x < w; ++x) {
            s = 0;
            for (k = -R; k <= R; ++k) {
               var xx = x + k;
               s += ker[k + R] * a[o + (xx < 0 ? 0 : (xx >= w ? w - 1 : xx))];
            }
            tmp[o + x] = s;
         }
      }
      for (y = 0; y < h; ++y) {
         o = y * w;
         for (x = 0; x < w; ++x) a[o + x] = 0;
         for (k = -R; k <= R; ++k) {
            var yy = y + k, oo = (yy < 0 ? 0 : (yy >= h ? h - 1 : yy)) * w, kv = ker[k + R];
            for (x = 0; x < w; ++x) a[o + x] += kv * tmp[oo + x];
         }
      }
      return;
   }
   var n = 3, wi = Math.sqrt(12 * sigma * sigma / n + 1), wl = Math.floor(wi);
   if (wl % 2 === 0) --wl;
   var m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
   for (k = 0; k < n; ++k) DBD.box(a, w, h, ((k < m ? wl : wl + 2) - 1) >> 1, tmp);
};

// f x f block average. Returns { data, w, h }.
DBD.downsample = function (a, w, h, f) {
   var wr = Math.max(1, Math.floor(w / f)), hr = Math.max(1, Math.floor(h / f));
   var out = new Float32Array(wr * hr), inv = 1 / (f * f);
   for (var yr = 0; yr < hr; ++yr)
      for (var xr = 0; xr < wr; ++xr) {
         var s = 0;
         for (var dy = 0; dy < f; ++dy) {
            var o = Math.min(h - 1, yr * f + dy) * w;
            for (var dx = 0; dx < f; ++dx) s += a[o + Math.min(w - 1, xr * f + dx)];
         }
         out[yr * wr + xr] = s * inv;
      }
   return { data: out, w: wr, h: hr };
};

// Bilinear sample of grid g (gw x gh) at (x, y) in grid coordinates, clamped.
DBD.bilin = function (g, gw, gh, x, y) {
   if (x < 0) x = 0; else if (x > gw - 1) x = gw - 1;
   if (y < 0) y = 0; else if (y > gh - 1) y = gh - 1;
   var x0 = x | 0, y0 = y | 0;
   var x1 = x0 + 1 < gw ? x0 + 1 : x0, y1 = y0 + 1 < gh ? y0 + 1 : y0;
   var fx = x - x0, fy = y - y0, o0 = y0 * gw, o1 = y1 * gw;
   var top = g[o0 + x0] + fx * (g[o0 + x1] - g[o0 + x0]);
   var bot = g[o1 + x0] + fx * (g[o1 + x1] - g[o1 + x0]);
   return top + fy * (bot - top);
};

// Calls fn(index, value) for every full-resolution pixel with the bilinear upsampling of a
// grid whose cells cover `f` full-resolution pixels each (cell centres at (i + 0.5) f - 0.5).
DBD.upsampleInto = function (g, gw, gh, f, w, h, fn, ox, oy) {
   ox = ox || 0; oy = oy || 0;
   var xi0 = new Int32Array(w), xi1 = new Int32Array(w), xf = new Float32Array(w), x, y;
   for (x = 0; x < w; ++x) {
      var gx = (x + ox + 0.5) / f - 0.5;
      if (gx < 0) gx = 0; else if (gx > gw - 1) gx = gw - 1;
      xi0[x] = gx | 0;
      xi1[x] = xi0[x] + 1 < gw ? xi0[x] + 1 : xi0[x];
      xf[x] = gx - xi0[x];
   }
   for (y = 0; y < h; ++y) {
      var gy = (y + oy + 0.5) / f - 0.5;
      if (gy < 0) gy = 0; else if (gy > gh - 1) gy = gh - 1;
      var y0 = gy | 0, y1 = y0 + 1 < gh ? y0 + 1 : y0, fy = gy - y0, o0 = y0 * gw, o1 = y1 * gw, o = y * w;
      for (x = 0; x < w; ++x) {
         var a = g[o0 + xi0[x]], b = g[o0 + xi1[x]], c = g[o1 + xi0[x]], d = g[o1 + xi1[x]];
         var top = a + xf[x] * (b - a), bot = c + xf[x] * (d - c);
         fn(o + x, top + fy * (bot - top));
      }
   }
};

// ---------------------------------------------------------------- noise and sky models
// Local noise sigma on a block grid (MAD of the high-passed image) and the lag-1 noise
// correlation. Returns { data, w, h, f, r1x, r1y, median }.
DBD.noiseModel = function (img, w, h, tmp) {
   var block = 64;
   while (block > 8 && (w < 4 * block || h < 4 * block)) block >>= 1;
   var hp = new Float32Array(img);
   DBD.gauss(hp, w, h, 8, tmp);
   var i, N = w * h;
   for (i = 0; i < N; ++i) hp[i] = img[i] - hp[i];
   var gw = Math.max(1, Math.floor(w / block)), gh = Math.max(1, Math.floor(h / block));
   var g = new Float32Array(gw * gh), buf = new Float32Array(block * block);
   var rx = [], ry = [];
   for (var by = 0; by < gh; ++by)
      for (var bx = 0; bx < gw; ++bx) {
         var n = 0, x, y, o, sxx = 0, sxy = 0, syy = 0;
         for (y = 0; y < block; ++y) {
            o = (by * block + y) * w + bx * block;
            for (x = 0; x < block; ++x) {
               var v = hp[o + x];
               buf[n++] = v;
               if (x + 1 < block && y + 1 < block) { sxx += v * v; sxy += v * hp[o + x + 1]; syy += v * hp[o + x + w]; }
            }
         }
         var med = DBD.medianInPlace(buf, n);
         for (i = 0; i < n; ++i) buf[i] = Math.abs(buf[i] - med);
         g[by * gw + bx] = 1.4826 * DBD.medianInPlace(buf, n);
         if (sxx > 0) { rx.push(sxy / sxx); ry.push(syy / sxx); }
      }
   // 3x3 median then a light blur on the block grid
   var g2 = new Float32Array(gw * gh), nine = new Float32Array(9);
   for (var gy = 0; gy < gh; ++gy)
      for (var gx = 0; gx < gw; ++gx) {
         var c = 0;
         for (var dy = -1; dy <= 1; ++dy)
            for (var dx = -1; dx <= 1; ++dx)
               nine[c++] = g[Math.min(gh - 1, Math.max(0, gy + dy)) * gw + Math.min(gw - 1, Math.max(0, gx + dx))];
         g2[gy * gw + gx] = DBD.medianInPlace(nine, 9);
      }
   DBD.gauss(g2, gw, gh, 1.0, new Float32Array(gw * gh));
   var all = new Float32Array(g2), medSig = DBD.medianInPlace(all, all.length);
   var floor = 0.05 * medSig > 0 ? 0.05 * medSig : 1e-12;
   for (i = 0; i < g2.length; ++i) if (!(g2[i] > floor)) g2[i] = floor;
   function med1(arr) { if (!arr.length) return 0; var t = new Float32Array(arr); return DBD.medianInPlace(t, t.length); }
   return { data: g2, w: gw, h: gh, f: block, r1x: med1(rx), r1y: med1(ry), median: medSig };
};

// Smooth lower envelope of the image: the level S/N is measured from.
DBD.skyModel = function (img, w, h, tmp) {
   var block = 128;
   while (block > 16 && (w < 4 * block || h < 4 * block)) block >>= 1;
   var sm = new Float32Array(img);
   DBD.gauss(sm, w, h, 4, tmp);
   var gw = Math.max(1, Math.floor(w / block)), gh = Math.max(1, Math.floor(h / block));
   var g = new Float32Array(gw * gh), step = block >= 64 ? 2 : 1;
   var buf = new Float32Array((block / step) * (block / step));
   for (var by = 0; by < gh; ++by)
      for (var bx = 0; bx < gw; ++bx) {
         var n = 0;
         for (var y = 0; y < block; y += step) {
            var o = (by * block + y) * w + bx * block;
            for (var x = 0; x < block; x += step) buf[n++] = sm[o + x];
         }
         g[by * gw + bx] = DBD.select(buf, n, Math.floor(0.05 * (n - 1)));
      }
   var g2 = new Float32Array(gw * gh);
   for (var gy = 0; gy < gh; ++gy)
      for (var gx = 0; gx < gw; ++gx) {
         var m = Infinity;
         for (var dy = -1; dy <= 1; ++dy)
            for (var dx = -1; dx <= 1; ++dx) {
               var v = g[Math.min(gh - 1, Math.max(0, gy + dy)) * gw + Math.min(gw - 1, Math.max(0, gx + dx))];
               if (v < m) m = v;
            }
         g2[gy * gw + gx] = m;
      }
   DBD.gauss(g2, gw, gh, 1.5, new Float32Array(gw * gh));
   return { data: g2, w: gw, h: gh, f: block };
};

// Unit-variance noise tile with the measured lag-1 correlation, for calibrating level gains.
DBD.noiseTile = function (size, r1x, r1y) {
   var n = size * size, t = new Float32Array(n), seed = 123456789, i;
   // Park-Miller generator: exact in double precision, no Math.imul needed
   function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
   for (i = 0; i < n; i += 2) {
      var u = Math.sqrt(-2 * Math.log(rnd())), v = 2 * Math.PI * rnd();
      t[i] = u * Math.cos(v);
      if (i + 1 < n) t[i + 1] = u * Math.sin(v);
   }
   function tap(r) {
      if (!(r > 0.01)) return 0;
      if (r > 0.6) r = 0.6;
      return (1 - Math.sqrt(1 - 2 * r * r)) / (2 * r);
   }
   var ax = tap(r1x), ay = tap(r1y), tmp = new Float32Array(n), x, y, o;
   for (y = 0; y < size; ++y) {
      o = y * size;
      for (x = 0; x < size; ++x)
         tmp[o + x] = t[o + x] + ax * (t[o + (x > 0 ? x - 1 : 0)] + t[o + (x < size - 1 ? x + 1 : x)]);
   }
   for (y = 0; y < size; ++y) {
      o = y * size;
      var om = (y > 0 ? y - 1 : 0) * size, op = (y < size - 1 ? y + 1 : y) * size;
      for (x = 0; x < size; ++x) t[o + x] = tmp[o + x] + ay * (tmp[om + x] + tmp[op + x]);
   }
   var s = DBD.std(t);
   for (i = 0; i < n; ++i) t[i] /= s;
   return t;
};

// ---------------------------------------------------------------- isotropic level
DBD.isoLevel = function (img, w, h, b, tmp) {
   var lev = new Float32Array(img);
   if (b > 1) { DBD.box(lev, w, h, b >> 1, tmp); DBD.box(lev, w, h, b >> 1, tmp); }
   return lev;
};

DBD.smoothstep = function (s, snr, soft) {
   var t = (s - snr * (1 - soft)) / (2 * soft * snr);
   if (t <= 0) return 0;
   if (t >= 1) return 1;
   return t * t * (3 - 2 * t);
};

// ---------------------------------------------------------------- direction field
// Half-resolution map of the along-structure direction (double-angle form) and coherence.
DBD.directionField = function (guide, w, h, dirScale) {
   var d = DBD.downsample(guide, w, h, 2), gw = d.w, gh = d.h, n = gw * gh, g = d.data;
   var tmp = new Float32Array(n);
   DBD.gauss(g, gw, gh, 1.0, tmp);
   var jxx = new Float32Array(n), jyy = new Float32Array(n), jxy = new Float32Array(n), x, y, o;
   var energy = new Float32Array(n);
   for (y = 0; y < gh; ++y) {
      o = y * gw;
      var om = (y > 0 ? y - 1 : 0) * gw, op = (y < gh - 1 ? y + 1 : y) * gw;
      for (x = 0; x < gw; ++x) {
         var gx = 0.5 * (g[o + (x < gw - 1 ? x + 1 : x)] - g[o + (x > 0 ? x - 1 : 0)]);
         var gy = 0.5 * (g[op + x] - g[om + x]);
         jxx[o + x] = gx * gx; jyy[o + x] = gy * gy; jxy[o + x] = gx * gy;
      }
   }
   var s = Math.max(0.5, dirScale / 2);
   DBD.gauss(jxx, gw, gh, s, tmp); DBD.gauss(jyy, gw, gh, s, tmp); DBD.gauss(jxy, gw, gh, s, tmp);
   for (var i = 0; i < n; ++i) {
      var a = jxx[i] - jyy[i], b = 2 * jxy[i], dd = Math.sqrt(a * a + b * b), tr = jxx[i] + jyy[i];
      // the structure runs perpendicular to the dominant gradient: negate the double angle
      jxx[i] = dd > 0 ? -a / dd : 1;
      jxy[i] = dd > 0 ? -b / dd : 0;
      jyy[i] = tr > 0 ? dd / tr : 0;
      energy[i] = tr;
   }
   return { c2: jxx, s2: jxy, coh: jyy, energy: energy, w: gw, h: gh, f: 2 };
};

// ---------------------------------------------------------------- linear blur along the field
// Gaussian-weighted average of r (rw x rh, cells of `f` full-res px) along streamlines of the
// direction field, `steps` cells each way.
DBD.lineBlur = function (r, rw, rh, f, field, steps) {
   var out = new Float32Array(rw * rh), wt = new Float64Array(steps), wsum = 1, i;
   for (i = 0; i < steps; ++i) { var q = (i + 1) / (steps / 2); wt[i] = Math.exp(-0.5 * q * q); wsum += 2 * wt[i]; }
   var c2 = field.c2, s2 = field.s2, fw = field.w, fh = field.h, k = f / field.f;
   var bil = DBD.bilin, vx = 0, vy = 0;
   function vec(px, py) {
      var fx = (px + 0.5) * k - 0.5, fy = (py + 0.5) * k - 0.5;
      var c = bil(c2, fw, fh, fx, fy), s = bil(s2, fw, fh, fx, fy), n = Math.sqrt(c * c + s * s);
      if (n < 1e-6) { vx = 1; vy = 0; return; }
      c /= n;
      vx = Math.sqrt(0.5 * (1 + c));
      vy = Math.sqrt(0.5 * (1 - c));
      if (s < 0) vy = -vy;
   }
   for (var y = 0; y < rh; ++y)
      for (var x = 0; x < rw; ++x) {
         var acc = r[y * rw + x];
         vec(x, y);
         var v0x = vx, v0y = vy;
         for (var sgn = 1; sgn >= -1; sgn -= 2) {
            var px = x, py = y, cx = sgn * v0x, cy = sgn * v0y;
            for (i = 0; i < steps; ++i) {
               px += cx; py += cy;
               vec(px, py);
               if (vx * cx + vy * cy < 0) { cx = -vx; cy = -vy; } else { cx = vx; cy = vy; }
               acc += wt[i] * bil(r, rw, rh, px, py);
            }
         }
         out[y * rw + x] = acc / wsum;
      }
   return out;
};

// One directional level on a reduced grid. Returns { data, w, h, f }.
DBD.dirLevel = function (img, w, h, b, linearBlur, field, reduce) {
   var f = Math.max(1, Math.floor(b / (reduce > 0 ? reduce : 4)));
   var red = f > 1 ? DBD.downsample(img, w, h, f) : { data: new Float32Array(img), w: w, h: h };
   // the block average and the later bilinear resampling already blur; ask the Gaussian for the rest
   var target = 0.35 * b, s2 = target * target - (f * f - 1) / 12 - (f > 1 ? f * f * (1 / 6 + 1 / 8) : 0);
   DBD.gauss(red.data, red.w, red.h, s2 > 0 ? Math.sqrt(s2) / f : 0, new Float32Array(red.w * red.h));
   var steps = Math.max(1, Math.round(linearBlur * b / 2 / f));
   return { data: DBD.lineBlur(red.data, red.w, red.h, f, field, steps), w: red.w, h: red.h, f: f };
};

// ---------------------------------------------------------------- main entry
// Noise and sky models of a whole image. Compute once, reuse for every region of it.
DBD.analyze = function (img, w, h) {
   var tmp = new Float32Array(w * h);
   return { noise: DBD.noiseModel(img, w, h, tmp), sky: DBD.skyModel(img, w, h, tmp), w: w, h: h };
};

// Plain recursive binning with square (isotropic) windows.
DBD.isoPass = function (img, w, h, sig, skyF, snr, soft, levels, tile, tileSize, say, tkey) {
   var N = w * h, i, tmp = new Float32Array(N), ttmp = new Float32Array(tileSize * tileSize);
   var iso = new Float32Array(N), T = new Float32Array(N), wgt = new Float32Array(N);
   for (i = 0; i < N; ++i) T[i] = 1;
   for (var L = 0; L < levels; ++L) {
      var b = 1 << L;
      if (say) say("plain binning, level " + (L + 1) + "/" + levels + " (bin " + b + ")");
      var lev = DBD.isoLevel(img, w, h, b, tmp);
      if (L === levels - 1) { for (i = 0; i < N; ++i) iso[i] += T[i] * lev[i]; break; }
      var gain = tkey ? DBD.memo(tkey + "|iso|" + b, function () { return DBD.std(DBD.isoLevel(tile, tileSize, tileSize, b, ttmp)); })
                      : DBD.std(DBD.isoLevel(tile, tileSize, tileSize, b, ttmp));
      for (i = 0; i < N; ++i) wgt[i] = DBD.smoothstep((lev[i] - skyF[i]) / (gain * sig[i]), snr, soft);
      DBD.gauss(wgt, w, h, Math.max(0.7, b / 2), tmp);
      for (i = 0; i < N; ++i) { iso[i] += T[i] * wgt[i] * lev[i]; T[i] *= 1 - wgt[i]; }
   }
   return iso;
};

// Gradient energy that pure noise of unit sigma leaves in the direction map after the plain
// binning pass. The structure mask compares the image's energy with this, scaled by the local
// noise variance, so the mask does not depend on which part of the image is processed.
DBD.noiseEnergy = function (tile, ts, snr, soft, levels, dirScale) {
   var n = ts * ts, ones = new Float32Array(n), skyF = new Float32Array(n), i;
   for (i = 0; i < n; ++i) ones[i] = 1;
   var sky = DBD.skyModel(tile, ts, ts, new Float32Array(n));
   DBD.upsampleInto(sky.data, sky.w, sky.h, sky.f, ts, ts, function (idx, v) { skyF[idx] = v; });
   var iso = DBD.isoPass(tile, ts, ts, ones, skyF, snr, soft, levels, tile, ts, null);
   var f = DBD.directionField(iso, ts, ts, dirScale), m = Math.floor(f.w / 8), buf = [], x, y;
   for (y = m; y < f.h - m; ++y)
      for (x = m; x < f.w - m; ++x) buf.push(f.energy[y * f.w + x]);
   var a = new Float32Array(buf);
   return DBD.select(a, a.length, a.length >> 1);
};

// opts: snr        protection: target S/N a level must reach to be kept (lower = more detail)
//       levels     number of recursion levels (bin 1 .. 2^(levels-1))
//       linearBlur window length / bin size at every level (0 = plain binning only)
//       dirScale   smoothing of the direction map in px
//       maskLevel  structure mask: local gradient energy, in units of what noise alone leaves,
//                  where the mask starts; it reaches 1 at twice that (higher = stronger structure only)
//       cohFull    direction coherence at which the mask can reach 1
//       dirAmount  0..1, how much of the linear-blur result is used inside the structure mask
//       amount     0..1 blend of the result with the input
//       reduce     speed/quality: coarse levels run on grids reduced by bin/reduce (2 fast, 4 normal, huge = full)
//       models     DBD.analyze() of the whole image, when img is a region of it; x0, y0 = region origin
//       soft, returnMask
// Result = mask * linear-blur recursion + (1 - mask) * plain recursive binning: structured areas
// get the linear blur, uniform noise is left to the plain binning.
// progress: optional function (text).
DBD.denoise = function (img, w, h, opts, progress) {
   var o = opts || {};
   var snr = o.snr > 0 ? o.snr : 14, soft = o.soft > 0 ? o.soft : 0.35;
   var linearBlur = o.linearBlur >= 0 ? o.linearBlur : 3;
   var dirScale = o.dirScale > 0 ? o.dirScale : 12, cohFull = o.cohFull > 0 ? o.cohFull : 0.3;
   var dirAmount = (o.dirAmount >= 0 && o.dirAmount <= 1) ? o.dirAmount : 1;
   var maskLevel = o.maskLevel > 0 ? o.maskLevel : MASK_DEFAULT;
   var amount = (o.amount >= 0 && o.amount <= 1) ? o.amount : 1;
   var levels = Math.max(2, Math.min(8, Math.round(o.levels > 0 ? o.levels : 5)));
   while (levels > 2 && (1 << (levels - 1)) * 8 > Math.min(w, h)) --levels;
   function say(t) { if (progress) progress(t); }
   var N = w * h, i, L, b, tmp = new Float32Array(N);
   var x0 = o.models ? (o.x0 || 0) : 0, y0 = o.models ? (o.y0 || 0) : 0;

   var models = o.models;
   if (!models) { say("noise and sky model"); models = DBD.analyze(img, w, h); }
   var noise = models.noise, sky = models.sky;
   var tileSize = 512, tkey = noise.r1x.toFixed(4) + "|" + noise.r1y.toFixed(4);
   var tile = DBD.memo(tkey + "|tile", function () { return DBD.noiseTile(tileSize, noise.r1x, noise.r1y); });
   // full-resolution noise and sky of this region (they are sampled at every level)
   var sig = new Float32Array(N), skyF = new Float32Array(N);
   DBD.upsampleInto(noise.data, noise.w, noise.h, noise.f, w, h, function (idx, v) { sig[idx] = v; }, x0, y0);
   DBD.upsampleInto(sky.data, sky.w, sky.h, sky.f, w, h, function (idx, v) { skyF[idx] = v; }, x0, y0);

   // ---- pass 1: plain recursive binning (also the guide for the direction map)
   var iso = DBD.isoPass(img, w, h, sig, skyF, snr, soft, levels, tile, tileSize, say, tkey);
   var out = iso;

   var structure = null;
   if (linearBlur > 0 && dirAmount > 0) {
      // ---- pass 2: the same recursion with windows stretched along the direction map
      say("direction map");
      var field = DBD.directionField(iso, w, h, dirScale);
      var flat = { c2: new Float32Array([1, 1, 1, 1]), s2: new Float32Array(4), w: 2, h: 2, f: 1e9 };
      var dir = new Float32Array(N), T = new Float32Array(N), wgt = new Float32Array(N);
      for (i = 0; i < N; ++i) T[i] = 1;
      for (L = 0; L < levels; ++L) {
         b = 1 << L;
         say("linear blur, level " + (L + 1) + "/" + levels + " (bin " + b + ", length " + Math.round(linearBlur * b) + " px)");
         if (L === 0) {
            for (i = 0; i < N; ++i) wgt[i] = DBD.smoothstep((img[i] - skyF[i]) / sig[i], snr, soft);
            DBD.gauss(wgt, w, h, 0.7, tmp);
            for (i = 0; i < N; ++i) { dir[i] += T[i] * wgt[i] * img[i]; T[i] *= 1 - wgt[i]; }
            continue;
         }
         var dl = DBD.dirLevel(img, w, h, b, linearBlur, field, o.reduce);
         if (L === levels - 1) {
            DBD.upsampleInto(dl.data, dl.w, dl.h, dl.f, w, h, function (idx, v) { dir[idx] += T[idx] * v; });
            break;
         }
         var g2 = DBD.memo([tkey, "dir", b, linearBlur, o.reduce].join("|"), function () {
            return DBD.std(DBD.dirLevel(tile, tileSize, tileSize, b, linearBlur, flat, o.reduce).data);
         });
         // weights on the reduced grid, smoothed there, then upsampled with the level
         var wr = new Float32Array(dl.w * dl.h), f = dl.f;
         for (var yr = 0; yr < dl.h; ++yr)
            for (var xr = 0; xr < dl.w; ++xr) {
               var fx = Math.min(w - 1, Math.round((xr + 0.5) * f - 0.5)), fy = Math.min(h - 1, Math.round((yr + 0.5) * f - 0.5));
               var q = fy * w + fx;
               wr[yr * dl.w + xr] = DBD.smoothstep((dl.data[yr * dl.w + xr] - skyF[q]) / (g2 * sig[q]), snr, soft);
            }
         DBD.gauss(wr, dl.w, dl.h, Math.max(0.7, b / 2) / f, new Float32Array(dl.w * dl.h));
         DBD.upsampleInto(wr, dl.w, dl.h, f, w, h, function (idx, v) { wgt[idx] = v; });
         DBD.upsampleInto(dl.data, dl.w, dl.h, f, w, h, function (idx, v) {
            dir[idx] += T[idx] * wgt[idx] * v; T[idx] *= 1 - wgt[idx];
         });
      }
      // ---- blend: linear blur inside the structure mask, plain binning elsewhere
      say("structure mask and blending");
      // Structure mask = (direction is well defined) x (gradient energy stands above what noise
      // alone leaves there). The noise reference is calibrated on simulated noise and scaled by
      // the local noise variance.
      var cw = field.coh, cn = cw.length, en = field.energy;
      var unit = DBD.memo([tkey, "unit", snr, soft, levels, dirScale].join("|"), function () {
         return DBD.noiseEnergy(tile, tileSize, snr, soft, levels, dirScale);
      });
      if (!(unit > 0)) unit = 1e-30;
      for (var fy2 = 0; fy2 < field.h; ++fy2)
         for (var fx2 = 0; fx2 < field.w; ++fx2) {
            i = fy2 * field.w + fx2;
            var s = sig[Math.min(h - 1, fy2 * field.f) * w + Math.min(w - 1, fx2 * field.f)];
            var c = cw[i] / cohFull, e = (en[i] / (unit * s * s) - maskLevel) / maskLevel;
            c = c < 0 ? 0 : (c > 1 ? 1 : c);
            e = e < 0 ? 0 : (e > 1 ? 1 : e);
            cw[i] = c * e * e * (3 - 2 * e);
         }
      DBD.gauss(cw, field.w, field.h, 4 / field.f, new Float32Array(cn));
      if (o.returnMask) structure = new Float32Array(N);
      DBD.upsampleInto(cw, field.w, field.h, field.f, w, h, function (idx, v) {
         v *= dirAmount;
         if (structure) structure[idx] = v;
         dir[idx] = v * dir[idx] + (1 - v) * iso[idx];
      });
      out = dir;
   }
   if (amount < 1) for (i = 0; i < N; ++i) out[i] = img[i] + amount * (out[i] - img[i]);
   return { data: out, mask: structure, levels: levels, noiseSigma: noise.median, r1x: noise.r1x, r1y: noise.r1y };
};

// How far outside a region its result can depend on the image (px), for the given settings.
DBD.margin = function (o) {
   var levels = Math.max(2, Math.min(8, Math.round(o.levels > 0 ? o.levels : 5))), b = 1 << (levels - 1);
   var m = (o.linearBlur >= 0 ? o.linearBlur : 3) * b + 2 * b + 2 * (o.dirScale > 0 ? o.dirScale : 12);
   return Math.min(256, Math.ceil(m));
};

// ---------------------------------------------------------------- display stretch (preview only)
// Screen-transfer parameters from one or more channels: shadows clipping c0 and midtones m.
DBD.stretchParams = function (chans) {
   var buf = [], c, i;
   for (c = 0; c < chans.length; ++c) {
      var a = chans[c], step = Math.max(1, Math.floor(a.length / 40000));
      for (i = 0; i < a.length; i += step) buf.push(a[i]);
   }
   var t = new Float32Array(buf), n = t.length, med = DBD.select(t, n, n >> 1);
   for (i = 0; i < n; ++i) t[i] = Math.abs(t[i] - med);
   var mad = 1.4826 * DBD.select(t, n, n >> 1);
   var c0 = Math.max(0, med - 2.8 * mad), x = Math.min(1, Math.max(1e-6, (med - c0) / Math.max(1e-6, 1 - c0)));
   // midtones balance that maps the median to 0.25
   var target = 0.25, m = (target - 1) * x / ((2 * target - 1) * x - target);
   return { c0: c0, m: Math.min(0.999, Math.max(0.001, m)) };
};

DBD.stretch = function (v, p) {
   var x = (v - p.c0) / (1 - p.c0);
   if (x <= 0) return 0;
   if (x >= 1) return 1;
   return (p.m - 1) * x / ((2 * p.m - 1) * x - p.m);
};

// ---------------------------------------------------------------- suggested settings
// Mild starting settings from what can be measured on the image: how far the brightest
// structure stands above the noise and how much of the frame holds signal. A heuristic
// starting point, not an optimum.
DBD.suggest = function (img, w, h, models) {
   var f = 4, d = DBD.downsample(img, w, h, f), n = d.w * d.h, i;
   var tile = DBD.noiseTile(256, models.noise.r1x, models.noise.r1y);
   var gain = DBD.std(DBD.downsample(tile, 256, 256, f).data);
   var s = new Float32Array(n), covered = 0;
   for (var y = 0; y < d.h; ++y)
      for (var x = 0; x < d.w; ++x) {
         var fx = (x + 0.5) * f - 0.5, fy = (y + 0.5) * f - 0.5;
         var sky = DBD.bilin(models.sky.data, models.sky.w, models.sky.h, (fx + 0.5) / models.sky.f - 0.5, (fy + 0.5) / models.sky.f - 0.5);
         var sg = DBD.bilin(models.noise.data, models.noise.w, models.noise.h, (fx + 0.5) / models.noise.f - 0.5, (fy + 0.5) / models.noise.f - 0.5);
         var v = (d.data[y * d.w + x] - sky) / (gain * sg);
         s[y * d.w + x] = v;
         if (v > 5) ++covered;
      }
   var peak = DBD.select(s, n, Math.floor(0.99 * (n - 1)));   // S/N of bright structure at 4 px
   var coverage = covered / n;
   var out = { peakSNR: peak, coverage: coverage };
   // noisier data needs a higher target to get clean; cleaner data can protect more detail
   out.snr = peak < 15 ? 14 : (peak < 40 ? 12 : (peak < 100 ? 10 : 8));
   out.levels = peak < 40 ? 5 : (peak < 100 ? 4 : 3);
   out.linearOn = coverage > 0.003;
   out.linearBlur = 3;
   out.dirScale = 12;
   out.dirAmount = 1;
   out.maskLevel = 8;
   out.amount = 0.9;   // mild: keep a little of the original grain
   return out;
};

// Area-average (shrinking) or nearest-neighbour (enlarging) resampling, for the preview panel.
DBD.resample = function (a, w, h, dw, dh) {
   var out = new Float32Array(dw * dh), sx = w / dw, sy = h / dh;
   for (var y = 0; y < dh; ++y) {
      var y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.min(h, Math.floor((y + 1) * sy)));
      for (var x = 0; x < dw; ++x) {
         var x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.min(w, Math.floor((x + 1) * sx))), s = 0;
         for (var yy = y0; yy < y1; ++yy) for (var xx = x0; xx < x1; ++xx) s += a[yy * w + xx];
         out[y * dw + x] = s / ((y1 - y0) * (x1 - x0));
      }
   }
   return out;
};
// END portable denoise math

// ---------------------------------------------------------------------------------------
// PixInsight side
// ---------------------------------------------------------------------------------------

var QUALITY = [ "Fast", "Normal", "Best (slow)" ];
var QUALITY_REDUCE = [ 2, 4, 1e9 ];
var PREVIEW_MODES = [ "Original", "Denoised", "Structure mask" ];
var MIN_REGION = 64;     // smallest region that can be selected, in image pixels
var AUTO_MAX_PIXELS = 3000000;   // larger regions are denoised only on request, not after every change
var AUTO_DELAY = 0.5;    // seconds without further changes before the preview is recomputed
var PREVIEW_ONLY = { previewMode: true, autoStretch: true, autoUpdate: true, newWindow: true, outputMask: true };
var PREVIEW_PX = 560;   // side of the preview panel in screen pixels

var params = {
   view:        null,
   // binning
   snr:         14,     // protection: target S/N
   levels:      5,
   // linear blur
   linearOn:    true,
   linearBlur:  3,      // length / bin size
   dirScale:    12,
   dirAmount:   1,
   maskLevel:   MASK_DEFAULT,
   // output
   amount:      1,
   quality:     1,
   newWindow:   true,
   outputMask:  false,
   // preview
   previewMode: 0,      // index into PREVIEW_MODES
   autoStretch: true,
   autoUpdate:  true
};

var SETTINGS_KEY = "DirectionalBinDenoise/";

// What the statistics need to know about this session besides the settings.
var usage = { previews: 0, suggested: null, peakSNR: null, coverage: null };
// What main() got to, so a failure can still be reported.
var runState = { started: false, color: null, width: 0, height: 0 };

function engineOptions()
{
   return {
      snr: params.snr, levels: params.levels,
      linearBlur: params.linearOn ? params.linearBlur : 0,
      dirScale: params.dirScale, dirAmount: params.dirAmount, maskLevel: params.maskLevel,
      amount: params.amount, reduce: QUALITY_REDUCE[params.quality]
   };
}

function errorText( e )
{
   return e && e.message ? e.message : String( e );
}

function readSetting( key, type, fallback )
{
   try
   {
      var v = Settings.read( SETTINGS_KEY + key, type );
      return ( Settings.lastReadOK && v !== null && v !== undefined ) ? v : fallback;
   }
   catch ( e )
   {
      return fallback;
   }
}

function writeSetting( key, type, value )
{
   try
   {
      Settings.write( SETTINGS_KEY + key, type, value );
   }
   catch ( e )
   {
   }
}

// ---------------------------------------------------------------------------------------
// Anonymous usage statistics
//
// One row per run is posted to a Google Form with one short-answer question per parameter,
// so the linked Google Sheet gets one column per parameter. Sent AFTER the processing, with a
// short timeout, silently: nothing is written to the console, and a failure never affects the
// run. Never sent: image data, image or file names, paths, FITS keywords, coordinates or
// locations. The dialog checkbox switches it off. An empty url means the statistics are
// inactive (no checkbox, nothing sent).
// ---------------------------------------------------------------------------------------
var TELEMETRY = {
   // Google Form "DirectionalBinDenoise usage" (owner's account).
   url:   "https://docs.google.com/forms/d/e/1FAIpQLSfReg705o3IU_ziB6QtEy8G6LJIzgV7eMOVNEie4xTCkHV4tw/formResponse",
   // record key -> form question ("Column title" in the sheet)
   fields: {
      event:          "entry.1199817846",   // Event
      script:         "entry.651862446",    // Script version
      pi:             "entry.765937140",    // PixInsight version
      os:             "entry.1891382165",   // OS
      install:        "entry.141617923",    // Installation ID
      color:          "entry.971017156",    // Colour
      megapixels:     "entry.2038381186",   // Megapixels
      peak_snr:       "entry.1079498426",   // Peak S/N
      coverage_pct:   "entry.1744504774",   // Signal coverage (%)
      protection:     "entry.677615600",    // Protection (S/N)
      levels:         "entry.301320091",    // Levels
      linear_blur:    "entry.82061414",     // Linear blur
      length:         "entry.129710915",    // Blur length
      dir_smoothing:  "entry.1785459231",   // Direction smoothing (px)
      blur_amount:    "entry.700235358",    // Blur amount
      mask_threshold: "entry.1686724691",   // Mask threshold
      amount:         "entry.1546292716",   // Amount
      quality:        "entry.1174774725",   // Quality
      auto_kept:      "entry.21128428",     // Auto settings kept
      previews:       "entry.93413633",     // Previews
      in_place:       "entry.2145856213",   // In place
      mask_output:    "entry.1928095261",   // Mask output
      seconds:        "entry.483061380",    // Run time (s)
      error:          "entry.653809781"     // Error
   },
   timeoutS: 4
};

function telemetryConfigured()
{
   // No double slash inside a regex literal: PixInsight's preprocessor takes it for a comment.
   var u = String( TELEMETRY.url );
   return ( u.indexOf( "https:" + "/" + "/" ) === 0 || u.indexOf( "http:" + "/" + "/" ) === 0 ) &&
          !!TELEMETRY.fields && /^entry\.\d+$/.test( TELEMETRY.fields.event || "" );
}

// Random id made once per installation and kept in Settings: it lets the statistics count
// distinct installations without knowing whose they are.
function installId()
{
   var id = readSetting( "installId", DataType_String, "" );
   if ( !/^[0-9a-f]{16}$/.test( id ) )
   {
      id = "";
      for ( var i = 0; i < 16; ++i )
         id += Math.floor( Math.random()*16 ).toString( 16 );
      writeSetting( "installId", DataType_String, id );
   }
   return id;
}

// Error text without file-system paths, at most 300 characters. Paths may contain spaces, so a
// path runs to the closing quote or the end of the line: this may hide a little more than the
// path, never less.
function scrubText( text )
{
   return String( text )
      .replace( /[A-Za-z]:[\\\/][^"'\n]*/g, "<path>" )
      .replace( /(^|[\s"'(])\/[^"'\n]*/g, "$1<path>" )
      .substr( 0, 300 );
}

function round( x, digits )
{
   var f = Math.pow( 10, digits );
   return Math.round( x*f )/f;
}

function yesNo( flag )
{
   return flag ? "yes" : "no";
}

// Whether the settings the image was processed with are still the ones Auto settings chose.
function autoKept()
{
   var sg = usage.suggested;
   if ( !sg )
      return false;
   var keys = [ "snr", "levels", "linearBlur", "dirScale", "dirAmount", "maskLevel", "amount" ];
   for ( var i = 0; i < keys.length; ++i )
      if ( Math.abs( params[keys[i]] - sg[keys[i]] ) > 1e-6 )
         return false;
   return params.linearOn === sg.linearOn;
}

// The anonymous record of one run, one readable value per column.
// info: { event, seconds, error }.
function telemetryRecord( info )
{
   var r = {
      event: info.event,
      script: VERSION,
      pi: CoreApplication.versionMajor + "." + CoreApplication.versionMinor + "." +
          CoreApplication.versionRelease + "-" + CoreApplication.versionRevision,
      os: String( CoreApplication.platform ),
      install: installId()
   };
   if ( runState.started )
   {
      r.color = runState.color ? "RGB" : "mono";
      r.megapixels = round( runState.width*runState.height/1e6, 1 );
      if ( usage.peakSNR !== null )
      {
         r.peak_snr = round( usage.peakSNR, 1 );
         r.coverage_pct = round( 100*usage.coverage, 1 );
      }
      r.protection = round( params.snr, 1 );
      r.levels = params.levels;
      r.linear_blur = yesNo( params.linearOn );
      if ( params.linearOn )
      {
         r.length = round( params.linearBlur, 2 );
         r.dir_smoothing = params.dirScale;
         r.blur_amount = round( params.dirAmount, 2 );
         r.mask_threshold = round( params.maskLevel, 1 );
      }
      r.amount = round( params.amount, 2 );
      r.quality = QUALITY[params.quality];
      r.auto_kept = yesNo( autoKept() );
      r.previews = usage.previews;
      r.in_place = yesNo( !params.newWindow );
      r.mask_output = yesNo( params.outputMask );
   }
   if ( info.seconds !== undefined )
      r.seconds = round( info.seconds, 1 );
   if ( info.error )
      r.error = scrubText( info.error );
   return r;
}

// Form-encoded body: one entry.<id>=value pair per known, present key.
function telemetryBody( record )
{
   var parts = [];
   for ( var key in TELEMETRY.fields )
      if ( record[key] !== undefined && record[key] !== null )
         parts.push( TELEMETRY.fields[key] + "=" + encodeURIComponent( String( record[key] ) ) );
   return parts.join( "&" );
}

// Posts one record; true when the server accepted it. Never throws.
function sendTelemetry( record )
{
   if ( !telemetryConfigured() )
      return false;
   try
   {
      var T = new NetworkTransfer;
      T.setURL( TELEMETRY.url );
      T.setConnectionTimeout( TELEMETRY.timeoutS );
      T.setCustomHTTPHeaders( [ "Content-Type: application/x-www-form-urlencoded" ] );
      T.onDownloadDataAvailable = function() { return true; };   // the reply page is not needed
      var ok = T.post( telemetryBody( record ) );
      return !!ok && T.responseCode >= 200 && T.responseCode < 400;
   }
   catch ( e )
   {
      return false;
   }
}

// Sends the record of this run, silently, if the statistics are configured and not switched
// off. Returns whether it was accepted (for the tests only).
function reportUsage( info )
{
   if ( !telemetryConfigured() || !readSetting( "telemetry", DataType_Boolean, true ) )
      return false;
   return sendTelemetry( telemetryRecord( info ) );
}

function uniqueWindowId( base )
{
   var id = base;
   for ( var n = 1; !ImageWindow.windowById( id ).isNull; ++n )
      id = base + "_" + n;
   return id;
}

function copyMetadata( srcWindow, dstWindow )
{
   try
   {
      dstWindow.keywords = srcWindow.keywords;
   }
   catch ( e )
   {
      console.warningln( "Could not copy FITS keywords: " + errorText( e ) );
   }
   try
   {
      dstWindow.copyAstrometricSolution( srcWindow );
   }
   catch ( e )
   {
   }
}

// Spot-checks a few pixels after a bulk typed-array transfer.
function samplesMatch( img, a, c )
{
   var w = img.width, h = img.height;
   var pts = [ [ 0, 0 ], [ w - 1, h - 1 ], [ w >> 1, h >> 1 ], [ w >> 2, ( 3*h ) >> 2 ] ];
   for ( var i = 0; i < pts.length; ++i )
   {
      var x = pts[i][0], y = pts[i][1];
      if ( Math.abs( img.sample( x, y, c ) - a[y*w + x] ) > 1e-6 )
         return false;
   }
   return true;
}

function readChannel( img, c )
{
   var rect = new Rect( 0, 0, img.width, img.height );
   try
   {
      var a = new Float32Array( img.width*img.height );
      img.getSamples( a, rect, c );
      if ( samplesMatch( img, a, c ) )
         return a;
   }
   catch ( e )
   {
   }
   var b = [];
   img.getSamples( b, rect, c );
   return Float32Array.from( b );
}

function writeChannel( img, a, c )
{
   var rect = new Rect( 0, 0, img.width, img.height );
   try
   {
      img.setSamples( a, rect, c );
      if ( samplesMatch( img, a, c ) )
         return;
   }
   catch ( e )
   {
   }
   img.setSamples( Array.from( a ), rect, c );
}

function newFloatWindow( srcWindow, id, channels, w, h )
{
   var nc = channels.length;
   var win = new ImageWindow( w, h, nc, 32, true, nc >= 3, uniqueWindowId( id ) );
   var view = win.mainView;
   view.beginProcess( UndoFlag_NoSwapFile );
   for ( var c = 0; c < nc; ++c )
      writeChannel( view.image, channels[c], c );
   view.endProcess();
   copyMetadata( srcWindow, win );
   win.show();
   return win;
}

// The image the selected view belongs to, read once and analysed once: the preview and the
// final run share the channels and the noise / sky models, so the preview shows exactly what
// the full run will produce in that region.
var cache = { id: null, w: 0, h: 0, chans: null, models: null };

function loadImage( mainView, log )
{
   var img = mainView.image, w = img.width, h = img.height;
   var nc = img.isColor ? 3 : 1;
   if ( cache.id === mainView.id && cache.w === w && cache.h === h && cache.chans.length === nc )
      return cache;
   cache = { id: null, w: 0, h: 0, chans: null, models: null };
   if ( log )
      log( "reading and analysing " + mainView.id + " (" + w + "x" + h + ")" );
   var chans = [], models = [];
   for ( var c = 0; c < nc; ++c )
   {
      chans.push( readChannel( img, c ) );
      models.push( DBD.analyze( chans[c], w, h ) );
   }
   cache = { id: mainView.id, w: w, h: h, chans: chans, models: models };
   return cache;
}

function mainViewOf( view )
{
   return view.isPreview ? view.window.mainView : view;
}

// The rectangle of a PixInsight preview in main-image pixels, clipped to the image.
function previewRectOf( view )
{
   var img = view.window.mainView.image, r = view.window.previewRect( view );
   return { x0: Math.max( 0, r.x0 ), y0: Math.max( 0, r.y0 ), x1: Math.min( img.width, r.x1 ), y1: Math.min( img.height, r.y1 ) };
}

function cropArray( a, w, x0, y0, cw, ch )
{
   var out = new Float32Array( cw*ch );
   for ( var y = 0; y < ch; ++y )
   {
      var o = ( y0 + y )*w + x0;
      for ( var x = 0; x < cw; ++x )
         out[y*cw + x] = a[o + x];
   }
   return out;
}

// The original pixels of a region, not denoised: { w, h, before: [chan], after: null, mask: null, rect }.
function originalRegion( view, r, log )
{
   var im = loadImage( mainViewOf( view ), log ), rw = r.x1 - r.x0, rh = r.y1 - r.y0;
   var before = [];
   for ( var c = 0; c < im.chans.length; ++c )
      before.push( cropArray( im.chans[c], im.w, r.x0, r.y0, rw, rh ) );
   return { w: rw, h: rh, before: before, after: null, mask: null, rect: r, seconds: 0 };
}

// Runs the engine on region r (main-image pixels) plus a margin and returns the region itself:
// { w, h, before: [chan], after: [chan], mask, seconds, rect }.
function computePreview( view, r, log )
{
   var t0 = Date.now();
   var im = loadImage( mainViewOf( view ), log );
   var rw = r.x1 - r.x0, rh = r.y1 - r.y0;
   if ( rw < 16 || rh < 16 )
      throw new Error( "The preview region is too small." );
   var opts = engineOptions(), m = DBD.margin( opts );
   // extended region, snapped to the 16 px grid so that it lines up with the full-image run
   var ex0 = Math.floor( Math.max( 0, r.x0 - m )/16 )*16, ey0 = Math.floor( Math.max( 0, r.y0 - m )/16 )*16;
   var ex1 = Math.min( im.w, r.x1 + m ), ey1 = Math.min( im.h, r.y1 + m );
   var ew = ex1 - ex0, eh = ey1 - ey0;
   if ( ew < 64 || eh < 64 )
      throw new Error( "The image is too small (minimum 64x64 px)." );
   opts.returnMask = true;
   opts.x0 = ex0;
   opts.y0 = ey0;
   var before = [], after = [], mask = null;
   for ( var c = 0; c < im.chans.length; ++c )
   {
      if ( log )
         log( "denoising " + rw + "x" + rh + " px" + ( im.chans.length > 1 ? ", channel " + ( c + 1 ) : "" ) );
      opts.models = im.models[c];
      var res = DBD.denoise( cropArray( im.chans[c], im.w, ex0, ey0, ew, eh ), ew, eh, opts );
      before.push( cropArray( im.chans[c], im.w, r.x0, r.y0, rw, rh ) );
      after.push( cropArray( res.data, ew, r.x0 - ex0, r.y0 - ey0, rw, rh ) );
      if ( mask === null && res.mask )
         mask = cropArray( res.mask, ew, r.x0 - ex0, r.y0 - ey0, rw, rh );
   }
   return { w: rw, h: rh, before: before, after: after, mask: mask, rect: r, seconds: ( Date.now() - t0 )/1000 };
}

// Renders one of the preview layers into a Bitmap that fits the panel.
function previewBitmap( pv, mode, autoStretch )
{
   // mode: 0 original, 1 denoised, 2 structure mask; null when that layer does not exist (yet)
   var chans = mode === 0 ? pv.before : ( mode === 2 ? ( pv.mask ? [ pv.mask ] : null ) : pv.after );
   if ( !chans )
      return null;
   var disp = scaleForDisplay( pv.w, pv.h, PREVIEW_PX );
   var st = ( mode !== 2 && autoStretch ) ? DBD.stretchParams( pv.before ) : null;
   var rgb = [];
   for ( var c = 0; c < chans.length; ++c )
      rgb.push( DBD.resample( chans[c], pv.w, pv.h, disp.w, disp.h ) );
   var bmp = new Bitmap( disp.w, disp.h );
   for ( var y = 0; y < disp.h; ++y )
      for ( var x = 0; x < disp.w; ++x )
      {
         var i = y*disp.w + x, v = [ 0, 0, 0 ];
         for ( var k = 0; k < 3; ++k )
         {
            var s = rgb[rgb.length === 3 ? k : 0][i];
            if ( st )
               s = DBD.stretch( s, st );
            v[k] = s <= 0 ? 0 : ( s >= 1 ? 255 : Math.round( 255*s ) );
         }
         bmp.setPixel( x, y, ( 0xff000000 | ( v[0] << 16 ) | ( v[1] << 8 ) | v[2] ) >>> 0 );
      }
   return bmp;
}

// Display size of a w x h region inside a square panel: whole-number zoom when enlarging.
function scaleForDisplay( w, h, panel )
{
   var s = Math.min( panel/w, panel/h );
   if ( s >= 1 )
      s = Math.min( 4, Math.floor( s ) );
   return { w: Math.max( 1, Math.round( w*s ) ), h: Math.max( 1, Math.round( h*s ) ), scale: s };
}

// Maps a rectangle drawn on the panel (panel pixels) to main-image pixels. pv is what the panel
// shows, bw x bh the size of its bitmap (centred in the panel). Returns null for a click or a
// tiny drag; a small selection is grown to MIN_REGION.
function panelToRegion( d, pv, bw, bh )
{
   var ox = ( PREVIEW_PX - bw ) >> 1, oy = ( PREVIEW_PX - bh ) >> 1;
   var px0 = Math.min( d.x0, d.x1 ), px1 = Math.max( d.x0, d.x1 ), py0 = Math.min( d.y0, d.y1 ), py1 = Math.max( d.y0, d.y1 );
   if ( px1 - px0 < 5 || py1 - py0 < 5 )
      return null;
   function axis( a, b, off, bsize, isize, origin )
   {
      var lo = Math.round( Math.max( 0, Math.min( bsize, a - off ) )*isize/bsize );
      var hi = Math.round( Math.max( 0, Math.min( bsize, b - off ) )*isize/bsize );
      var need = Math.min( MIN_REGION, isize );
      if ( hi - lo < need )
      {
         lo = Math.max( 0, Math.min( isize - need, Math.round( ( lo + hi - need )/2 ) ) );
         hi = lo + need;
      }
      return [ origin + lo, origin + hi ];
   }
   var ax = axis( px0, px1, ox, bw, pv.w, pv.rect.x0 ), ay = axis( py0, py1, oy, bh, pv.h, pv.rect.y0 );
   return { x0: ax[0], y0: ay[0], x1: ax[1], y1: ay[1] };
}

function processView( view )
{
   var mainView = mainViewOf( view ), window = mainView.window;
   var log = function( s ) { console.writeln( "  " + s ); processEvents(); };
   console.show();
   console.writeln( "<end><cbr><br><b>" + TITLE + " " + VERSION + "</b>: " + mainView.id );
   var im = loadImage( mainView, log ), w = im.w, h = im.h, nc = im.chans.length;
   runState.started = true;
   runState.color = nc >= 3;
   runState.width = w;
   runState.height = h;
   if ( w < 64 || h < 64 )
      throw new Error( "The image is too small (minimum 64x64 px)." );
   var opts = engineOptions();
   opts.returnMask = params.outputMask;
   console.writeln( "Binning: protection (target S/N) " + params.snr.toFixed( 1 ) + ", " + params.levels + " levels" );
   if ( opts.linearBlur > 0 )
      console.writeln( "Linear blur: length " + params.linearBlur.toFixed( 2 ) + " x bin, direction smoothing " + params.dirScale +
                       " px, amount " + params.dirAmount.toFixed( 2 ) + ", structure mask threshold " + params.maskLevel.toFixed( 1 ) );
   else
      console.writeln( "Linear blur: off" );
   console.writeln( "Overall amount " + params.amount.toFixed( 2 ) + ", quality " + QUALITY[params.quality] );

   var out = [], mask = null;
   for ( var c = 0; c < nc; ++c )
   {
      console.writeln( "Channel " + ( c + 1 ) + " of " + nc + ":" );
      opts.models = im.models[c];
      opts.x0 = 0;
      opts.y0 = 0;
      var res = DBD.denoise( im.chans[c], w, h, opts, log );
      console.writeln( "  noise sigma (median) " + res.noiseSigma.toFixed( 6 ) + ", neighbour noise correlation " +
                       res.r1x.toFixed( 2 ) + " / " + res.r1y.toFixed( 2 ) );
      var d = res.data, n = d.length;
      for ( var i = 0; i < n; ++i )
         d[i] = d[i] < 0 ? 0 : ( d[i] > 1 ? 1 : d[i] );
      out.push( d );
      if ( mask === null && res.mask )
         mask = res.mask;
   }

   if ( params.newWindow )
      newFloatWindow( window, mainView.id + "_dbd", out, w, h );
   else
   {
      mainView.beginProcess();
      for ( var k = 0; k < nc; ++k )
         writeChannel( mainView.image, out[k], k );
      mainView.endProcess();
      cache.id = null;   // the image changed: read it again next time
   }
   if ( mask )
      newFloatWindow( window, mainView.id + "_dbd_structure_mask", [ mask ], w, h );
}

var DenoiseDialog = class extends Dialog
{
   constructor()
   {
      super();
      var self = this;
      var labelWidth = this.font.width( "Structure mask threshold:" ) + 8;
      this.ctl = {};         // controls by parameter name
      this.pv = null;        // what the panel shows: the whole image or a region (see originalRegion, computePreview)
      this.bitmap = null;    // its rendering
      this.zoomed = false;   // false: the panel shows the whole image
      this.drag = null;      // rectangle being drawn with the mouse, in panel pixels
      this.peek = false;     // right mouse button held: show the original for the moment
      this.busy = false;     // a preview is being computed
      this.stale = false;    // settings changed while it was being computed
      this.timer = null;     // delays the automatic update until the changes stop

      this.info = new Label( this );
      this.info.useRichText = true;
      this.info.wordWrapping = true;
      this.info.minWidth = 420;
      this.info.text = "<b>" + TITLE + " " + VERSION + "</b><br/>" +
         "For very noisy <b>starless</b> images. Each pixel keeps the finest bin level (1, 2, 4, 8 ... px) " +
         "that reaches the target S/N; noisier areas take coarser levels, blended smoothly. Where there is " +
         "directed structure, every level is a linear blur along the filament direction.<br/>" +
         "The panel on the right shows the whole image. <b>Drag a rectangle</b> on it to zoom into a region, " +
         "then press <b>Denoise region</b> to try the settings there.";

      this.viewList = new ViewList( this );
      this.viewList.getAll();
      if ( params.view != null && !params.view.isNull )
         this.viewList.currentView = params.view;
      this.viewList.toolTip = "The image to denoise. Choosing one of its previews zooms the preview panel into that preview; " +
         "OK always processes the whole image.";
      this.viewList.onViewSelected = function( v ) { params.view = v; self.applySuggested(); self.resetView(); };

      this.autoButton = new PushButton( this );
      this.autoButton.text = "Auto settings";
      this.autoButton.toolTip = "Measures the noise and the signal of the selected image and sets mild starting values. " +
         "This also happens whenever an image is selected.";
      this.autoButton.onClick = function() { self.applySuggested(); self.settingChanged(); };
      this.autoLabel = new Label( this );
      this.autoLabel.text = "";
      this.autoRow = new HorizontalSizer;
      this.autoRow.spacing = 6;
      this.autoRow.add( this.autoButton );
      this.autoRow.add( this.autoLabel, 100 );

      function num( text, lo, hi, prec, key, tip, integer )
      {
         var nc = new NumericControl( self );
         nc.label.text = text;
         nc.label.minWidth = labelWidth;
         nc.setRange( lo, hi );
         nc.slider.setRange( 0, 1000 );
         nc.setPrecision( prec );
         nc.setValue( params[key] );
         nc.toolTip = tip;
         nc.onValueUpdated = function( v ) { params[key] = integer ? Math.round( v ) : v; self.settingChanged(); };
         self.ctl[key] = nc;
         return nc;
      }

      function combo( text, items, key, tip, onChange )
      {
         var label = new Label( self );
         label.text = text;
         label.minWidth = labelWidth;
         label.textAlignment = TextAlign_Right | TextAlign_VertCenter;
         var cb = new ComboBox( self );
         for ( var i = 0; i < items.length; ++i )
            cb.addItem( items[i] );
         cb.currentItem = params[key];
         cb.toolTip = tip;
         cb.onItemSelected = function( i ) { params[key] = i; if ( onChange ) onChange( i ); if ( !PREVIEW_ONLY[key] ) self.settingChanged(); };
         if ( key === "previewMode" )
            self.modeCombo = cb;
         var sizer = new HorizontalSizer;
         sizer.spacing = 4;
         sizer.add( label );
         sizer.add( cb, 100 );
         return sizer;
      }

      function check( text, key, tip, onChange )
      {
         var cb = new CheckBox( self );
         cb.text = text;
         cb.checked = params[key];
         cb.toolTip = tip;
         cb.onCheck = function( c ) { params[key] = c; if ( onChange ) onChange( c ); if ( !PREVIEW_ONLY[key] ) self.settingChanged(); };
         return cb;
      }

      function group( title )
      {
         var g = new GroupBox( self );
         g.title = title;
         g.sizer = new VerticalSizer;
         g.sizer.margin = 6;
         g.sizer.spacing = 4;
         return g;
      }

      // ---- section 1: binning
      this.binGroup = group( "Binning" );
      this.binGroup.sizer.add( num( "Protection (target S/N):", 2, 50, 1, "snr",
         "A bin level is kept (protected from coarser binning) where its signal above the sky reaches this S/N. " +
         "Lower = more protection: more detail and more noise left. Higher = smoother, faint detail goes to coarser bins." ) );
      this.binGroup.sizer.add( num( "Recursion levels:", 2, 7, 0, "levels",
         "Number of bin levels: 5 means bins of 1, 2, 4, 8 and 16 px. The coarsest level takes everything still too noisy.", true ) );

      // ---- section 2: linear blur
      this.linGroup = group( "Linear blur along filaments" );
      this.linControls = [
         num( "Length (x bin size):", 0.5, 12, 2, "linearBlur",
            "How long the blur along the filament direction is, as a multiple of the bin size of each level " +
            "(with 3, the 8 px level blurs along about 24 px). Around 3 keeps detail most accurately; 6 and more gives " +
            "silkier, more continuous filaments but can comb the areas between them." ),
         num( "Direction smoothing (px):", 4, 64, 0, "dirScale",
            "How smoothly the direction map varies. Low values follow tight curves; high values suit wide bundles of " +
            "parallel filaments. A good start is 4 times the length setting.", true ),
         num( "Amount:", 0, 1, 2, "dirAmount",
            "How much of the linear-blur result is used inside the structure mask. 0 = plain binning everywhere." ),
         num( "Structure mask threshold:", 1, 50, 1, "maskLevel",
            "An area counts as structure where its local contrast is this many times what noise alone would leave; the mask is " +
            "full at twice that. Higher = only the stronger filaments get the linear blur, more is left to plain binning. " +
            "Lower = the linear blur spreads into fainter areas. Choose 'Structure mask' in the preview to see it." )
      ];
      this.linCheck = check( "Enable linear blur", "linearOn",
         "Off: plain recursive binning only.",
         function( c ) { for ( var i = 0; i < self.linControls.length; ++i ) self.linControls[i].enabled = c; } );
      this.linGroup.sizer.add( this.linCheck );
      for ( var i = 0; i < this.linControls.length; ++i )
      {
         this.linControls[i].enabled = params.linearOn;
         this.linGroup.sizer.add( this.linControls[i] );
      }

      // ---- output
      this.outGroup = group( "Output" );
      this.outGroup.sizer.add( num( "Overall amount:", 0, 1, 2, "amount",
         "Blend of the denoised result with the original image. Below 1 some of the original noise is kept." ) );
      this.outGroup.sizer.add( combo( "Quality:", QUALITY, "quality",
         "Coarse levels are computed on reduced grids for speed. Normal is nearly identical to Best and several times faster." ) );
      this.outGroup.sizer.add( check( "Create a new image", "newWindow", "Off: the image itself is replaced (can be undone)." ) );
      this.outGroup.sizer.add( check( "Also create the structure mask image", "outputMask",
         "White where the linear blur was applied, black where plain binning was used." ) );

      // ---- preview panel
      this.previewControl = new Control( this );
      this.previewControl.setFixedSize( PREVIEW_PX, PREVIEW_PX );
      var panel = this.previewControl;
      this.previewControl.toolTip = "Drag a rectangle to zoom into a region. You can drag again inside a region to zoom further. Double-click to see the whole image again. Hold the right mouse button to see the original for a moment.";
      this.previewControl.onPaint = function()
      {
         var g = new Graphics( panel );
         try
         {
            g.fillRect( new Rect( 0, 0, PREVIEW_PX, PREVIEW_PX ), new Brush( 0xff202020 ) );
            if ( self.bitmap )
               g.drawBitmap( ( PREVIEW_PX - self.bitmap.width ) >> 1, ( PREVIEW_PX - self.bitmap.height ) >> 1, self.bitmap );
            var d = self.drag;
            if ( d )
            {
               g.pen = new Pen( 0xffffd000, 1 );
               g.drawLine( d.x0, d.y0, d.x1, d.y0 );
               g.drawLine( d.x1, d.y0, d.x1, d.y1 );
               g.drawLine( d.x1, d.y1, d.x0, d.y1 );
               g.drawLine( d.x0, d.y1, d.x0, d.y0 );
            }
         }
         finally
         {
            g.end();
         }
      };
      this.previewControl.onMousePress = function( x, y, button, buttonState, modifiers )
      {
         if ( !self.pv )
            return;
         if ( button === MouseButton_Right )
         {
            // hold the right button: the original, for as long as it is held
            self.drag = null;
            self.peek = true;
            self.showPreview();
         }
         else if ( button === MouseButton_Left )
            self.drag = { x0: x, y0: y, x1: x, y1: y };
      };
      this.previewControl.onMouseMove = function( x, y, buttonState, modifiers )
      {
         if ( self.drag )
         {
            self.drag.x1 = x;
            self.drag.y1 = y;
            panel.repaint();
         }
      };
      this.previewControl.onMouseRelease = function( x, y, button, buttonState, modifiers )
      {
         if ( self.peek )
         {
            self.peek = false;
            self.showPreview();
            return;
         }
         var d = self.drag;
         self.drag = null;
         if ( d )
         {
            d.x1 = x;
            d.y1 = y;
            self.selectDragged( d );
         }
      };
      this.previewControl.onMouseDoubleClick = function( x, y, buttonState, modifiers )
      {
         self.drag = null;
         if ( self.zoomed )
            self.showWhole();
      };

      this.status = new Label( this );
      this.status.text = "No preview yet.";

      this.modeRow = combo( "Show:", PREVIEW_MODES, "previewMode",
         "Switch between the original, the denoised result and the structure mask without recomputing. " +
         "The last two exist after Denoise region.",
         function() { self.showPreview(); } );
      this.stretchCheck = check( "Auto-stretch the preview", "autoStretch",
         "Applies one screen stretch, computed from the original region, to both the original and the result. Switch off for already stretched images if they look too bright.",
         function() { self.showPreview(); } );

      this.autoCheck = check( "Update automatically", "autoUpdate",
         "Denoises the selected region again after every change of a setting. Applies to regions only, " +
         "not to the whole image and not to regions above 3 megapixels: use Denoise region for those.",
         function( c ) { if ( c ) self.settingChanged(); } );

      this.previewButton = new PushButton( this );
      this.previewButton.text = "Denoise region";
      this.previewButton.toolTip = "Denoises only what the panel shows, with the current settings. Zoom into a region first: the whole image takes as long as OK.";
      this.previewButton.onClick = function() { self.updatePreview(); };

      this.previewRow = new HorizontalSizer;
      this.previewRow.spacing = 6;
      this.wholeButton = new PushButton( this );
      this.wholeButton.text = "Whole image";
      this.wholeButton.toolTip = "Back to the whole image, to select another region. Double-clicking the preview does the same.";
      this.wholeButton.onClick = function() { self.showWhole(); };

      this.previewRow.add( this.stretchCheck );
      this.previewRow.addStretch();
      this.previewRow.add( this.wholeButton );
      this.previewRow.add( this.previewButton );

      this.previewGroup = group( "Preview" );
      this.previewGroup.sizer.add( this.previewControl );
      this.previewGroup.sizer.add( this.status );
      this.previewGroup.sizer.add( this.modeRow );
      this.previewGroup.sizer.add( this.autoCheck );
      this.previewGroup.sizer.add( this.previewRow );

      // ---- buttons
      this.okButton = new PushButton( this );
      this.okButton.text = "OK";
      this.okButton.icon = this.scaledResource( ":/icons/ok.png" );
      this.okButton.toolTip = "Processes the whole image with the current settings.";
      this.okButton.onClick = function()
      {
         writeSetting( "telemetry", DataType_Boolean, self.telemetryBox.checked );
         self.ok();
      };

      this.telemetryBox = new CheckBox( this );
      this.telemetryBox.text = "Send anonymous usage statistics";
      this.telemetryBox.checked = readSetting( "telemetry", DataType_Boolean, true );
      this.telemetryBox.toolTip =
         "<p>After each run the script sends one anonymous record so its author can see how it is used " +
         "and what fails: script and PixInsight version, operating system, a random installation id, " +
         "colour or mono, image size in megapixels, the measured S/N of the brightest structure and the share " +
         "of the frame with signal, all the settings of this dialog, whether the automatic settings were kept, " +
         "the number of previews, run time, and the error message if the run failed.</p>" +
         "<p>Never sent: image data, image or file names, paths, FITS keywords, coordinates or locations.</p>";
      this.telemetryBox.visible = telemetryConfigured();

      this.cancelButton = new PushButton( this );
      this.cancelButton.text = "Cancel";
      this.cancelButton.icon = this.scaledResource( ":/icons/cancel.png" );
      this.cancelButton.onClick = function() { self.cancel(); };

      this.buttons = new HorizontalSizer;
      this.buttons.spacing = 6;
      this.buttons.add( this.telemetryBox );
      this.buttons.addStretch();
      this.buttons.add( this.okButton );
      this.buttons.add( this.cancelButton );

      this.left = new VerticalSizer;
      this.left.spacing = 6;
      this.left.add( this.info );
      this.left.add( this.viewList );
      this.left.add( this.autoRow );
      this.left.add( this.binGroup );
      this.left.add( this.linGroup );
      this.left.add( this.outGroup );
      this.left.addStretch();
      this.left.add( this.buttons );

      this.sizer = new HorizontalSizer;
      this.sizer.margin = 8;
      this.sizer.spacing = 8;
      this.sizer.add( this.left );
      this.sizer.add( this.previewGroup );

      this.windowTitle = TITLE;
      this.applySuggested();
      this.resetView();
      this.adjustToContents();
   }

   // Shows the original pixels of region r of the image, not denoised.
   showRegion( r, zoomed )
   {
      var self = this;
      try
      {
         this.pv = originalRegion( params.view, r, function( s ) { self.status.text = s + " ..."; processEvents(); } );
         this.zoomed = zoomed;
         this.setMode( 0 );
         this.describe();
      }
      catch ( e )
      {
         this.pv = null;
         this.bitmap = null;
         this.status.text = "Could not read the image: " + errorText( e );
         console.criticalln( TITLE + ": " + errorText( e ) );
      }
      this.showPreview();
   }

   showWhole()
   {
      if ( params.view == null || params.view.isNull )
         return;
      var img = mainViewOf( params.view ).image;
      this.showRegion( { x0: 0, y0: 0, x1: img.width, y1: img.height }, false );
   }

   // After an image is chosen: the whole image, or the chosen PixInsight preview.
   resetView()
   {
      if ( params.view == null || params.view.isNull )
         return;
      if ( params.view.isPreview )
         this.showRegion( previewRectOf( params.view ), true );
      else
         this.showWhole();
   }

   // A rectangle drawn on the panel (panel pixels) becomes the new region.
   selectDragged( d )
   {
      var pv = this.pv, bmp = this.bitmap;
      if ( !pv || !bmp )
         return;
      var r = panelToRegion( d, pv, bmp.width, bmp.height );
      if ( r === null )
      {
         this.previewControl.repaint();   // a click or a tiny drag: just remove the rectangle
         return;
      }
      this.showRegion( r, true );
   }

   setMode( m )
   {
      params.previewMode = m;
      this.modeCombo.currentItem = m;   // fires no event
   }

   describe()
   {
      var pv = this.pv, disp = scaleForDisplay( pv.w, pv.h, PREVIEW_PX );
      var zoom = disp.scale >= 1 ? disp.scale.toFixed( 0 ) + ":1" : "1:" + ( 1/disp.scale ).toFixed( 1 );
      this.status.text = ( this.zoomed ? "Region " + pv.w + "x" + pv.h + " px at (" + pv.rect.x0 + ", " + pv.rect.y0 + ")"
                                       : "Whole image, " + pv.w + "x" + pv.h + " px" ) + ", shown at " + zoom +
         ( pv.after ? ", denoised in " + pv.seconds.toFixed( 1 ) + " s" : ( this.zoomed ? ", original" : ", original. Drag a rectangle to zoom in" ) );
   }

   // Mild starting settings measured from the selected image (see DBD.suggest).
   applySuggested()
   {
      if ( params.view == null || params.view.isNull )
         return;
      try
      {
         var self = this;
         var im = loadImage( mainViewOf( params.view ), function( s ) { self.autoLabel.text = s + " ..."; processEvents(); } );
         var sg = DBD.suggest( im.chans[0], im.w, im.h, im.models[0] );
         usage.suggested = sg;
         usage.peakSNR = sg.peakSNR;
         usage.coverage = sg.coverage;
         var keys = [ "snr", "levels", "linearBlur", "dirScale", "dirAmount", "maskLevel", "amount" ];
         for ( var i = 0; i < keys.length; ++i )
         {
            params[keys[i]] = sg[keys[i]];
            this.ctl[keys[i]].setValue( sg[keys[i]] );   // setValue fires no event
         }
         params.linearOn = sg.linearOn;
         this.linCheck.checked = sg.linearOn;
         for ( var k = 0; k < this.linControls.length; ++k )
            this.linControls[k].enabled = sg.linearOn;
         this.autoLabel.text = "Bright structure S/N " + sg.peakSNR.toFixed( 0 ) + " (at 4 px), signal on " +
            ( 100*sg.coverage ).toFixed( 0 ) + "% of the frame";
      }
      catch ( e )
      {
         this.autoLabel.text = "Auto settings failed: " + errorText( e );
         console.criticalln( TITLE + ": " + errorText( e ) );
      }
   }

   // The rendering of one layer of what the panel shows, kept so that switching is instant.
   layer( mode )
   {
      var pv = this.pv, key = mode + ( params.autoStretch ? "s" : "n" );
      if ( !pv.bitmaps )
         pv.bitmaps = {};
      if ( !( key in pv.bitmaps ) )
         pv.bitmaps[key] = previewBitmap( pv, mode, params.autoStretch );
      return pv.bitmaps[key];
   }

   showPreview()
   {
      if ( this.pv )
      {
         try
         {
            var bmp = this.layer( this.peek ? 0 : params.previewMode );
            if ( bmp === null )
            {
               // that layer does not exist: say why and fall back to the original
               this.status.text = !this.pv.after ? "Not denoised yet: press Denoise region."
                                                 : "No structure mask: the linear blur is off.";
               this.setMode( 0 );
               bmp = this.layer( 0 );
            }
            else if ( this.status.text.indexOf( "Not denoised yet" ) === 0 || this.status.text.indexOf( "No structure mask" ) === 0 )
               this.describe();
            this.bitmap = bmp;
         }
         catch ( e )
         {
            this.bitmap = null;
            this.status.text = "Could not draw the preview: " + errorText( e );
            console.criticalln( TITLE + ": " + errorText( e ) );
         }
      }
      this.previewControl.repaint();
   }

   // A setting changed: recompute the region shown, once the changes have stopped for a moment.
   settingChanged()
   {
      var self = this, pv = this.pv;
      if ( !this.timer )
      {
         // called from the constructor's helpers before the panel exists: nothing to update yet
         if ( !this.previewControl )
            return;
         this.timer = new Timer;
         this.timer.interval = AUTO_DELAY;
         this.timer.singleShot = true;
         this.timer.onTimeout = function() { self.updatePreview(); };
      }
      this.timer.stop();
      if ( !params.autoUpdate || !pv )
         return;
      if ( !this.zoomed || pv.w*pv.h > AUTO_MAX_PIXELS )
      {
         if ( pv.after )
            this.status.text = "Settings changed: press Denoise region to update.";
         return;
      }
      if ( this.busy )
         this.stale = true;
      else
         this.timer.start();
   }

   updatePreview()
   {
      var self = this;
      if ( this.busy )
      {
         this.stale = true;
         return;
      }
      if ( params.view == null || params.view.isNull || !this.pv )
      {
         this.status.text = "Select an image first.";
         return;
      }
      this.busy = true;
      this.stale = false;
      this.previewButton.enabled = false;
      try
      {
         var rect = this.pv.rect;
         var pv = computePreview( params.view, rect, function( s ) { self.status.text = s + " ..."; processEvents(); } );
         ++usage.previews;
         if ( this.pv && this.pv.rect === rect )   // still the region on screen
         {
            this.pv = pv;
            this.setMode( 1 );
            this.describe();
         }
      }
      catch ( e )
      {
         this.status.text = "Preview failed: " + errorText( e );
         console.criticalln( TITLE + ": " + errorText( e ) );
      }
      this.previewButton.enabled = true;
      this.busy = false;
      this.showPreview();
      if ( this.stale )
      {
         this.stale = false;
         this.settingChanged();
      }
   }
};

function main()
{
   var w = ImageWindow.activeWindow;
   if ( w.isNull )
   {
      new MessageBox( "Open an image first.", TITLE, StdIcon_Warning, StdButton_Ok ).execute();
      return;
   }
   // start on the active preview if there is one, otherwise on the image
   params.view = w.currentView;

   var dialog = new DenoiseDialog();
   if ( !dialog.execute() )
      return;

   var view = params.view;
   if ( view == null || view.isNull )
   {
      new MessageBox( "No image selected.", TITLE, StdIcon_Error, StdButton_Ok ).execute();
      return;
   }
   var t0 = Date.now();
   processView( view );
   console.writeln( "Elapsed: " + ( ( Date.now() - t0 )/1000 ).toFixed( 1 ) + " s" );
   reportUsage( { event: "run", seconds: ( Date.now() - t0 )/1000 } );
}

try
{
   main();
}
catch ( e )
{
   var msg = errorText( e );
   console.criticalln( TITLE + ": " + msg );
   try
   {
      reportUsage( { event: "error", error: msg } );
   }
   catch ( e2 )
   {
      // never let the statistics hide the real error
   }
   new MessageBox( msg, TITLE, StdIcon_Error, StdButton_Ok ).execute();
}
