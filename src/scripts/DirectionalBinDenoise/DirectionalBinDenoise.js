// DirectionalBinDenoise: recursive adaptive binning with a linear blur along the local
// structure direction at every recursion level. For very noisy, starless, faint stacks.

#feature-id    Utilities > DirectionalBinDenoise
#feature-info  Denoises very noisy starless images by recursive adaptive binning: every pixel \
   keeps the finest bin level that reaches a target S/N, coarser levels fill in the rest and \
   all levels are blended smoothly. Inside a structure mask the bins are stretched along the \
   local filament direction (linear blur); uniform areas are left to plain binning.

#include <pjsr/Sizer.jsh>
#include <pjsr/StdButton.jsh>
#include <pjsr/StdIcon.jsh>
#include <pjsr/UndoFlag.jsh>
#include <pjsr/NumericControl.jsh>
#include <pjsr/FrameStyle.jsh>
#include <pjsr/TextAlign.jsh>

#include "DirectionalBinDenoise-engine.jsh"

#define TITLE   "DirectionalBinDenoise"
#define VERSION "0.1.0"

var QUALITY = [ "Fast", "Normal", "Best (slow)" ];
var QUALITY_REDUCE = [ 2, 4, 1e9 ];
// name, linear blur, direction smoothing
var PRESETS = [ [ "Standard", 3, 12 ], [ "Long (silky)", 6, 24 ], [ "Plain binning only", 0, 12 ] ];

function DBDParameters() {
   this.targetView = null;
   this.snr = 14;            // protection
   this.levels = 5;
   this.linearBlur = 3;
   this.dirScale = 12;
   this.dirAmount = 1;
   this.maskLevel = 4;       // structure mask threshold
   this.amount = 1;
   this.quality = 1;
   this.newWindow = true;
   this.outputMask = false;

   var reals = [ "snr", "levels", "linearBlur", "dirScale", "dirAmount", "maskLevel", "amount", "quality" ];
   var bools = [ "newWindow", "outputMask" ];

   this.load = function () {
      var i;
      for (i = 0; i < reals.length; ++i)
         if (Parameters.has(reals[i])) this[reals[i]] = Parameters.getReal(reals[i]);
      for (i = 0; i < bools.length; ++i)
         if (Parameters.has(bools[i])) this[bools[i]] = Parameters.getBoolean(bools[i]);
      this.levels = Math.round(this.levels);
      this.quality = Math.max(0, Math.min(QUALITY.length - 1, Math.round(this.quality)));
   };

   this.save = function () {
      var i;
      for (i = 0; i < reals.length; ++i) Parameters.set(reals[i], this[reals[i]]);
      for (i = 0; i < bools.length; ++i) Parameters.set(bools[i], this[bools[i]]);
   };
}

var params = new DBDParameters();

function readChannel(image, c) {
   var a = new Float32Array(image.width * image.height);
   image.getSamples(a, new Rect(image.width, image.height), c);
   return a;
}

function writeWindow(refWindow, w, h, nc, id, channels, history) {
   var win = new ImageWindow(w, h, nc, 32, true, nc >= 3, id);
   try { win.keywords = refWindow.keywords; } catch (e) {}
   var view = win.mainView, rect = new Rect(w, h);
   view.beginProcess(UndoFlag_NoSwapFile);
   try {
      for (var c = 0; c < nc; ++c) view.image.setSamples(channels[c], rect, c);
   } finally {
      try { view.endProcess(); } catch (e) {}   // keep the original error visible
   }
   try {
      var kw = win.keywords;
      for (var i = 0; i < history.length; ++i) kw.push(new FITSKeyword("HISTORY", "", history[i]));
      win.keywords = kw;
   } catch (e) {}
   try {
      if (refWindow.hasAstrometricSolution) win.copyAstrometricSolution(refWindow);
   } catch (e) {}
   win.show();
   win.zoomToFit();
}

function execute(p) {
   var view = p.targetView;
   if (!view || view.isNull) throw new Error("Select an image.");
   var image = view.image, w = image.width, h = image.height, nc = image.numberOfChannels;
   if (w < 64 || h < 64) throw new Error("The image is too small (minimum 64x64 px).");

   var t0 = Date.now();
   console.show();
   console.writeln("<end><cbr><br><b>" + TITLE + " " + VERSION + "</b>");
   console.writeln("Target: " + view.id + "  (" + w + "x" + h + ", " + nc + " channel" + (nc > 1 ? "s" : "") + ")");
   console.writeln(format("Protection (target S/N) %.1f, levels %d, linear blur %.2f x bin, direction smoothing %.0f px",
                          p.snr, p.levels, p.linearBlur, p.dirScale));
   console.writeln(format("Linear blur amount %.2f, structure mask threshold %.1f, overall amount %.2f, quality: %s",
                          p.dirAmount, p.maskLevel, p.amount, QUALITY[p.quality]));

   var opts = { snr: p.snr, levels: p.levels, linearBlur: p.linearBlur, dirScale: p.dirScale,
                dirAmount: p.dirAmount, maskLevel: p.maskLevel, amount: p.amount,
                reduce: QUALITY_REDUCE[p.quality], returnMask: p.outputMask };
   var outCh = [], maskCh = null;
   for (var c = 0; c < nc; ++c) {
      console.writeln("<br>Channel " + c + ":");
      var a = readChannel(image, c);
      var r = DBD.denoise(a, w, h, opts, function (text) {
         console.writeln("  " + text);
         processEvents();
      });
      console.writeln(format("  Noise sigma (median) %.6f, neighbour noise correlation %.2f / %.2f, levels used %d",
                             r.noiseSigma, r.r1x, r.r1y, r.levels));
      // keep the result inside the valid range of the image
      var d = r.data, n = d.length;
      for (var i = 0; i < n; ++i) d[i] = d[i] < 0 ? 0 : (d[i] > 1 ? 1 : d[i]);
      outCh.push(d);
      if (p.outputMask && r.mask && maskCh === null) maskCh = [ r.mask ];
      a = r = null;
      gc();
   }

   var history = [ TITLE + " " + VERSION + format(": snr=%.1f levels=%d blur=%.2f dir=%.0f dirAmount=%.2f mask=%.1f amount=%.2f",
                                                    p.snr, p.levels, p.linearBlur, p.dirScale, p.dirAmount, p.maskLevel, p.amount) ];
   if (p.newWindow) {
      writeWindow(view.window, w, h, nc, view.id + "_dbd", outCh, history);
   } else {
      var rect = new Rect(w, h);
      view.beginProcess();
      try {
         for (var k = 0; k < nc; ++k) view.image.setSamples(outCh[k], rect, k);
      } finally {
         try { view.endProcess(); } catch (e) {}
      }
   }
   if (maskCh) writeWindow(view.window, w, h, 1, view.id + "_dbd_structure_mask", maskCh, history);
   console.writeln(format("<br>Done in %.1f s.", (Date.now() - t0) / 1000));
}

function DBDDialog() {
   this.__base__ = Dialog;
   this.__base__();
   var self = this;
   var labelWidth = this.font.width("Protection (target S/N):M");

   this.helpLabel = new Label(this);
   this.helpLabel.frameStyle = FrameStyle_Box;
   this.helpLabel.margin = 6;
   this.helpLabel.wordWrapping = true;
   this.helpLabel.useRichText = true;
   this.helpLabel.minWidth = 48 * this.font.width("M");
   this.helpLabel.text = "<b>" + TITLE + " " + VERSION + "</b> &mdash; for very noisy starless images. " +
      "Each pixel keeps the finest bin level (1, 2, 4, 8 ... px) that reaches the target S/N; " +
      "noisier areas take coarser levels, blended smoothly. Inside the structure mask every level " +
      "is a linear blur along the local filament direction, with a length proportional to its bin " +
      "size; uniform areas are left to plain binning.";

   this.viewLabel = new Label(this);
   this.viewLabel.text = "Target image:";
   this.viewLabel.minWidth = labelWidth;
   this.viewLabel.textAlignment = TextAlign_Right | TextAlign_VertCenter;
   this.viewList = new ViewList(this);
   this.viewList.getMainViews();
   var active = ImageWindow.activeWindow;
   if (!active.isNull) this.viewList.currentView = active.mainView;
   this.viewSizer = new HorizontalSizer;
   this.viewSizer.spacing = 4;
   this.viewSizer.add(this.viewLabel);
   this.viewSizer.add(this.viewList, 100);

   function numeric(text, value, lo, hi, prec, tip, onChange) {
      var n = new NumericControl(self);
      n.label.text = text;
      n.label.minWidth = labelWidth;
      n.setRange(lo, hi);
      n.slider.setRange(0, 200);
      n.setPrecision(prec);
      n.setValue(value);
      n.toolTip = tip;
      n.onValueUpdated = onChange;
      return n;
   }

   function comboRow(text, items, current, tip, onSelect) {
      var label = new Label(self);
      label.text = text;
      label.minWidth = labelWidth;
      label.textAlignment = TextAlign_Right | TextAlign_VertCenter;
      var combo = new ComboBox(self);
      for (var i = 0; i < items.length; ++i) combo.addItem(items[i]);
      combo.currentItem = current;
      combo.toolTip = tip;
      combo.onItemSelected = onSelect;
      var sizer = new HorizontalSizer;
      sizer.spacing = 4;
      sizer.add(label);
      sizer.add(combo, 100);
      return { sizer: sizer, combo: combo };
   }

   function checkRow(text, checked, tip, onCheck) {
      var box = new CheckBox(self);
      box.text = text;
      box.checked = checked;
      box.toolTip = tip;
      box.onCheck = onCheck;
      var sizer = new HorizontalSizer;
      sizer.addSpacing(labelWidth + 4);
      sizer.add(box);
      sizer.addStretch();
      return { sizer: sizer, box: box };
   }

   this.snrCtl = numeric("Protection (target S/N):", params.snr, 2, 50, 1,
      "A level is kept (protected from coarser binning) where its signal above the sky reaches this S/N. " +
      "Lower = more protection: more detail and more noise left. Higher = smoother, fainter detail goes to coarser bins.",
      function (v) { params.snr = v; });
   this.levelsCtl = numeric("Recursion levels:", params.levels, 2, 7, 0,
      "Number of bin levels: 5 means bins of 1, 2, 4, 8 and 16 px. The coarsest level takes everything still too noisy.",
      function (v) { params.levels = Math.round(v); });

   var presetNames = [ "(custom)" ];
   for (var i = 0; i < PRESETS.length; ++i) presetNames.push(PRESETS[i][0]);
   this.presetRow = comboRow("Linear blur preset:", presetNames, 0,
      "Sets 'Linear blur' and 'Direction smoothing' together. Standard keeps the most accurate detail; " +
      "Long gives silkier, more continuous filaments.",
      function (item) {
         if (item < 1) return;
         var p = PRESETS[item - 1];
         params.linearBlur = p[1]; params.dirScale = p[2];
         self.blurCtl.setValue(p[1]); self.dirCtl.setValue(p[2]);
      });
   this.blurCtl = numeric("Linear blur (x bin size):", params.linearBlur, 0, 12, 2,
      "Length of the blur along the filament direction, as a multiple of the bin size of each level " +
      "(bin 8 with 3 = about 24 px long). 0 switches the linear blur off (plain binning).",
      function (v) { params.linearBlur = v; self.presetRow.combo.currentItem = 0; });
   this.dirCtl = numeric("Direction smoothing (px):", params.dirScale, 4, 64, 0,
      "How smoothly the direction map varies. Higher suits wide bundles of parallel filaments; lower follows tight curves.",
      function (v) { params.dirScale = Math.round(v); self.presetRow.combo.currentItem = 0; });
   this.dirAmountCtl = numeric("Linear blur amount:", params.dirAmount, 0, 1, 2,
      "How much of the linear-blur result is used inside the structure mask. 0 = plain binning everywhere, 1 = full linear blur on structures.",
      function (v) { params.dirAmount = v; });
   this.maskCtl = numeric("Structure mask threshold:", params.maskLevel, 1, 20, 1,
      "An area counts as structure where its local contrast (gradient energy) is this many times the sky's; " +
      "the mask is full at twice that. Higher = only the stronger filaments get the linear blur and more of the frame " +
      "is left to plain binning. Lower = the linear blur spreads into fainter areas and eventually into the sky. " +
      "Use 'Also output the structure mask' to see it.",
      function (v) { params.maskLevel = v; });
   this.amountCtl = numeric("Overall amount:", params.amount, 0, 1, 2,
      "Blend of the denoised result with the original image. Below 1 some of the original noise is kept.",
      function (v) { params.amount = v; });

   this.qualityRow = comboRow("Quality:", QUALITY, params.quality,
      "Coarse levels are computed on reduced grids for speed. Normal is nearly identical to Best and several times faster.",
      function (item) { params.quality = item; });

   this.newWindowRow = checkRow("Create a new image", params.newWindow,
      "Unchecked: the target image is replaced (can be undone).",
      function (v) { params.newWindow = v; });
   this.maskRow = checkRow("Also output the structure mask", params.outputMask,
      "Shows where the linear blur was applied (white) and where plain binning was used (black).",
      function (v) { params.outputMask = v; });

   this.newInstanceButton = new ToolButton(this);
   this.newInstanceButton.icon = this.scaledResource(":/process-interface/new-instance.png");
   this.newInstanceButton.setScaledFixedSize(24, 24);
   this.newInstanceButton.toolTip = "New Instance";
   this.newInstanceButton.onMousePress = function () { params.save(); this.dialog.newInstance(); };

   this.okButton = new PushButton(this);
   this.okButton.text = "OK";
   this.okButton.icon = this.scaledResource(":/icons/ok.png");
   this.okButton.onClick = function () {
      params.targetView = self.viewList.currentView;
      if (!params.targetView || params.targetView.isNull) {
         new MessageBox("Select an image.", TITLE, StdIcon_Error, StdButton_Ok).execute();
         return;
      }
      self.ok();
   };
   this.cancelButton = new PushButton(this);
   this.cancelButton.text = "Cancel";
   this.cancelButton.icon = this.scaledResource(":/icons/cancel.png");
   this.cancelButton.onClick = function () { self.cancel(); };

   this.buttons = new HorizontalSizer;
   this.buttons.spacing = 6;
   this.buttons.add(this.newInstanceButton);
   this.buttons.addStretch();
   this.buttons.add(this.okButton);
   this.buttons.add(this.cancelButton);

   this.sizer = new VerticalSizer;
   this.sizer.margin = 8;
   this.sizer.spacing = 6;
   this.sizer.add(this.helpLabel);
   this.sizer.addSpacing(4);
   this.sizer.add(this.viewSizer);
   this.sizer.addSpacing(4);
   this.sizer.add(this.snrCtl);
   this.sizer.add(this.levelsCtl);
   this.sizer.addSpacing(4);
   this.sizer.add(this.presetRow.sizer);
   this.sizer.add(this.blurCtl);
   this.sizer.add(this.dirCtl);
   this.sizer.add(this.dirAmountCtl);
   this.sizer.add(this.maskCtl);
   this.sizer.addSpacing(4);
   this.sizer.add(this.amountCtl);
   this.sizer.add(this.qualityRow.sizer);
   this.sizer.add(this.newWindowRow.sizer);
   this.sizer.add(this.maskRow.sizer);
   this.sizer.addSpacing(6);
   this.sizer.add(this.buttons);

   this.windowTitle = TITLE;
   this.adjustToContents();
   this.setFixedSize();
}
DBDDialog.prototype = new Dialog;

function main() {
   params.load();
   if (Parameters.isViewTarget) {
      // instance dropped on a view: run with the stored settings, no dialog
      params.targetView = Parameters.targetView;
   } else {
      if (ImageWindow.activeWindow.isNull) {
         new MessageBox("Open an image first.", TITLE, StdIcon_Warning, StdButton_Ok).execute();
         return;
      }
      var dialog = new DBDDialog();
      if (!dialog.execute()) return;
      params.save();
   }
   try {
      execute(params);
   } catch (e) {
      console.criticalln(TITLE + ": " + e.message);
      new MessageBox(e.message, TITLE, StdIcon_Error, StdButton_Ok).execute();
   }
}

main();
