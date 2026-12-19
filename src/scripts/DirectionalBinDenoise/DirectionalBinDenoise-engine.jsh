// DirectionalBinDenoise engine: pure math on Float32Array channels, no PixInsight API.
// Written in ES5 so it runs in PJSR (SpiderMonkey) and in Node for tests.
//
// Recursive adaptive binning with a linear blur at every level:
//   level 0 = the image; level L = the image averaged over a window of bin size b = 2^L.
//   Working from the finest level up, every pixel takes the finest level whose S/N above
//   the sky reaches the target ("protection"); what is still too noisy is passed on to the
//   next, coarser level. Levels are blended with soft, smoothed masks (no patches).
//   The window of each level is stretched along the local structure direction:
//   length = linearBlur * b, width ~ 0.35 * b. Where the direction is poorly defined the
//   result falls back smoothly to isotropic windows.

var DBD = (typeof DBD !== "undefined") ? DBD : {};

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
DBD.upsampleInto = function (g, gw, gh, f, w, h, fn) {
   var xi0 = new Int32Array(w), xi1 = new Int32Array(w), xf = new Float32Array(w), x, y;
   for (x = 0; x < w; ++x) {
      var gx = (x + 0.5) / f - 0.5;
      if (gx < 0) gx = 0; else if (gx > gw - 1) gx = gw - 1;
      xi0[x] = gx | 0;
      xi1[x] = xi0[x] + 1 < gw ? xi0[x] + 1 : xi0[x];
      xf[x] = gx - xi0[x];
   }
   for (y = 0; y < h; ++y) {
      var gy = (y + 0.5) / f - 0.5;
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
// opts: snr        protection: target S/N a level must reach to be kept (lower = more detail)
//       levels     number of recursion levels (bin 1 .. 2^(levels-1))
//       linearBlur window length / bin size at every level (0 = plain binning only)
//       dirScale   smoothing of the direction map in px
//       maskLevel  structure mask: local gradient energy, in units of the sky's, where the mask
//                  starts; it reaches 1 at twice that (higher = only stronger structure)
//       cohFull    direction coherence at which the mask can reach 1
//       dirAmount  0..1, how much of the linear-blur result is used inside the structure mask
//       amount     0..1 blend of the result with the input
//       reduce     speed/quality: coarse levels run on grids reduced by bin/reduce (2 fast, 4 normal, huge = full)
//       soft, returnMask
// Result = mask * linear-blur recursion + (1 - mask) * plain recursive binning, where
// mask = dirAmount * structure mask: structured areas get the linear blur,
// uniform noise is left to the plain binning.
// progress: optional function (text).
DBD.denoise = function (img, w, h, opts, progress) {
   var o = opts || {};
   var snr = o.snr > 0 ? o.snr : 14, soft = o.soft > 0 ? o.soft : 0.35;
   var linearBlur = o.linearBlur >= 0 ? o.linearBlur : 3;
   var dirScale = o.dirScale > 0 ? o.dirScale : 12, cohFull = o.cohFull > 0 ? o.cohFull : 0.3;
   var dirAmount = (o.dirAmount >= 0 && o.dirAmount <= 1) ? o.dirAmount : 1;
   var maskLevel = o.maskLevel > 0 ? o.maskLevel : 4;
   var amount = (o.amount >= 0 && o.amount <= 1) ? o.amount : 1;
   var levels = Math.max(2, Math.min(8, Math.round(o.levels > 0 ? o.levels : 5)));
   while (levels > 2 && (1 << (levels - 1)) * 8 > Math.min(w, h)) --levels;
   function say(t) { if (progress) progress(t); }
   var N = w * h, i, L, b, tmp = new Float32Array(N);

   say("noise and sky model");
   var noise = DBD.noiseModel(img, w, h, tmp), sky = DBD.skyModel(img, w, h, tmp);
   var tileSize = 512, tile = DBD.noiseTile(tileSize, noise.r1x, noise.r1y), ttmp = new Float32Array(tileSize * tileSize);
   // full-resolution noise and sky (two arrays; they are sampled at every level)
   var sig = new Float32Array(N), skyF = new Float32Array(N);
   DBD.upsampleInto(noise.data, noise.w, noise.h, noise.f, w, h, function (idx, v) { sig[idx] = v; });
   DBD.upsampleInto(sky.data, sky.w, sky.h, sky.f, w, h, function (idx, v) { skyF[idx] = v; });

   // ---- pass 1: isotropic recursive binning (also the guide for the direction map)
   var iso = new Float32Array(N), T = new Float32Array(N), wgt = new Float32Array(N), lev;
   for (i = 0; i < N; ++i) T[i] = 1;
   for (L = 0; L < levels; ++L) {
      b = 1 << L;
      say("isotropic level " + (L + 1) + "/" + levels + " (bin " + b + ")");
      lev = DBD.isoLevel(img, w, h, b, tmp);
      if (L === levels - 1) { for (i = 0; i < N; ++i) iso[i] += T[i] * lev[i]; break; }
      var gain = DBD.std(DBD.isoLevel(tile, tileSize, tileSize, b, ttmp));
      for (i = 0; i < N; ++i) wgt[i] = DBD.smoothstep((lev[i] - skyF[i]) / (gain * sig[i]), snr, soft);
      DBD.gauss(wgt, w, h, Math.max(0.7, b / 2), tmp);
      for (i = 0; i < N; ++i) { iso[i] += T[i] * wgt[i] * lev[i]; T[i] *= 1 - wgt[i]; }
   }
   lev = null;
   var out = iso;

   var structure = null;
   if (linearBlur > 0 && dirAmount > 0) {
      // ---- pass 2: the same recursion with windows stretched along the direction map
      say("direction map");
      var field = DBD.directionField(iso, w, h, dirScale);
      var flat = { c2: new Float32Array([1, 1, 1, 1]), s2: new Float32Array(4), w: 2, h: 2, f: 1e9 };
      var dir = new Float32Array(N);
      for (i = 0; i < N; ++i) T[i] = 1;
      for (L = 0; L < levels; ++L) {
         b = 1 << L;
         say("directional level " + (L + 1) + "/" + levels + " (bin " + b + ", length " + Math.round(linearBlur * b) + " px)");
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
         var g2 = DBD.std(DBD.dirLevel(tile, tileSize, tileSize, b, linearBlur, flat, o.reduce).data);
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
      // ---- blend: directional where the direction is well defined, isotropic elsewhere
      say("blending");
      var cw = field.coh, cn = cw.length;
      // Structure mask = (direction is well defined) x (gradient energy stands above the sky's).
      // The sky reference is the 25th percentile of the energy map, so it holds even when the
      // object fills more than half of the frame.
      var en = field.energy, sub = new Float32Array(Math.ceil(cn / 7)), ns = 0;
      for (i = 0; i < cn; i += 7) sub[ns++] = en[i];
      var ref = DBD.select(sub, ns, Math.floor(0.25 * (ns - 1)));
      if (!(ref > 0)) ref = 1e-30;
      for (i = 0; i < cn; ++i) {
         var c = cw[i] / cohFull, e = (en[i] / ref - maskLevel) / maskLevel;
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

if (typeof module !== "undefined") module.exports = DBD;
